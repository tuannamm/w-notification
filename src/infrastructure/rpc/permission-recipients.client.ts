import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { ServiceRpcClient } from '@org/service-discovery-client';
import type {
  ListPermissionRecipientsOptions,
  PermissionRecipientsPort,
} from '../../application/ports/notification.ports';
import {
  DEFAULT_MAX_RECIPIENTS,
  DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
} from '../../bootstrap/config';
import { isValidUserId } from '../../domain/models/user-id';

const MAX_PERMISSION_PAGES = 1000;

export class PermissionExpansionTimeoutError extends Error {
  constructor() {
    super('Permission recipient expansion exceeded time budget');
    this.name = 'PermissionExpansionTimeoutError';
  }
}

export class MaxRecipientsExceededError extends Error {
  readonly reason = 'max-recipients-exceeded' as const;

  constructor() {
    super('Notification recipient count exceeded configured limit');
    this.name = 'MaxRecipientsExceededError';
  }
}

export interface PermissionListRpcRequest {
  readonly permission: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface PermissionListRpcResponse {
  readonly userIds: unknown;
  readonly nextCursor: unknown;
  readonly includesUnassignedDefaultMembers?: unknown;
}

export interface PermissionRecipientsClientOptions {
  readonly registryUrl: string;
  readonly serviceName: string;
  readonly pattern: string;
  readonly pageSize?: number;
  readonly timeoutMs?: number;
  readonly maxRecipients?: number;
}

type RpcSender = Pick<ServiceRpcClient, 'send' | 'close'>;

/**
 * Paginates authorization permission-recipient queries with bounded time and recipient count.
 *
 * `@ConsumedAnyEvent()` executes inside an open MongoDB `UnitOfWork` transaction that already
 * holds an `event_inbox` write. Bounding total expansion latency well below MongoDB's 60s
 * `transactionLifetimeLimitSeconds` ensures slow authorization RPCs abort and enter RabbitMQ
 * retry tiers instead of timing out the transaction unpredictably, while capping total recipients
 * fails fast (`NonRetryableError`) on oversized broadcasts rather than bloating the transaction.
 */
@Injectable()
export class ServicePermissionRecipientsClient
  implements PermissionRecipientsPort, OnModuleDestroy
{
  private readonly rpc: RpcSender;
  private readonly logger: Pick<Logger, 'warn'>;
  private readonly now: () => number;
  private readonly serviceName: string;
  private readonly pattern: string;
  private readonly pageSize?: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRecipients: number;

  constructor(
    options: PermissionRecipientsClientOptions,
    deps: {
      rpc?: RpcSender;
      logger?: Pick<Logger, 'warn'>;
      now?: () => number;
    } = {},
  ) {
    this.serviceName = options.serviceName;
    this.pattern = options.pattern;
    this.pageSize = options.pageSize;
    this.defaultTimeoutMs =
      options.timeoutMs ?? DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS;
    this.defaultMaxRecipients = options.maxRecipients ?? DEFAULT_MAX_RECIPIENTS;
    this.rpc =
      deps.rpc ?? new ServiceRpcClient({ registryUrl: options.registryUrl });
    this.logger =
      deps.logger ?? new Logger(ServicePermissionRecipientsClient.name);
    this.now = deps.now ?? (() => Date.now());
  }

  async listUserIdsByPermission(
    permission: string,
    options?: ListPermissionRecipientsOptions,
  ): Promise<readonly string[]> {
    const deadlineMs =
      options?.deadlineMs ?? this.now() + this.defaultTimeoutMs;
    const maxRecipients = options?.maxRecipients ?? this.defaultMaxRecipients;
    const collected: string[] = [];
    const collectedSet = new Set<string>();
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    let warnedIncomplete = false;
    let invalidSkippedCount = 0;

    const flushInvalidWarning = (): void => {
      if (invalidSkippedCount > 0) {
        this.logger.warn(
          JSON.stringify({
            event: 'invalid_permission_recipient_skipped',
            reason: 'invalid_user_id',
            skippedCount: invalidSkippedCount,
          }),
        );
      }
    };

    for (let page = 0; page < MAX_PERMISSION_PAGES; page++) {
      const remainingMs = deadlineMs - this.now();
      if (remainingMs <= 0) {
        flushInvalidWarning();
        throw new PermissionExpansionTimeoutError();
      }

      const payload: PermissionListRpcRequest = {
        permission,
        ...(this.pageSize !== undefined ? { limit: this.pageSize } : {}),
        ...(cursor !== undefined ? { cursor } : {}),
      };

      let timer: ReturnType<typeof setTimeout> | undefined;
      let result: PermissionListRpcResponse;
      try {
        result = await Promise.race([
          this.rpc.send<PermissionListRpcRequest, PermissionListRpcResponse>(
            this.serviceName,
            this.pattern,
            payload,
          ),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new PermissionExpansionTimeoutError());
            }, remainingMs);
          }),
        ]);
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }

      if (
        !result ||
        typeof result !== 'object' ||
        !Array.isArray(result.userIds)
      ) {
        throw new Error('Invalid permission recipients RPC response');
      }

      if (
        result.nextCursor !== null &&
        (typeof result.nextCursor !== 'string' || result.nextCursor.length === 0)
      ) {
        throw new Error(
          'Invalid nextCursor in permission recipients RPC response',
        );
      }

      if (
        result.includesUnassignedDefaultMembers !== undefined &&
        typeof result.includesUnassignedDefaultMembers !== 'boolean'
      ) {
        throw new Error(
          'Invalid includesUnassignedDefaultMembers in permission recipients RPC response',
        );
      }

      if (result.includesUnassignedDefaultMembers === true && !warnedIncomplete) {
        warnedIncomplete = true;
        this.logger.warn(
          JSON.stringify({
            event: 'permission_recipients_incomplete',
            reason: 'unassigned_default_members_omitted',
          }),
        );
      }

      for (const rawId of result.userIds) {
        if (!isValidUserId(rawId)) {
          invalidSkippedCount++;
          continue;
        }
        if (collectedSet.has(rawId)) {
          continue;
        }
        collectedSet.add(rawId);
        collected.push(rawId);
        // Allow 1 extra slot before excludeActor removes the triggering user downstream.
        if (collected.length > maxRecipients + 1) {
          flushInvalidWarning();
          throw new MaxRecipientsExceededError();
        }
      }

      if (result.nextCursor === null) {
        flushInvalidWarning();
        return collected;
      }

      if (seenCursors.has(result.nextCursor)) {
        flushInvalidWarning();
        throw new Error(
          'Duplicate cursor detected while paginating permission recipients',
        );
      }
      seenCursors.add(result.nextCursor);
      cursor = result.nextCursor;
    }

    flushInvalidWarning();
    throw new Error(
      'Exceeded maximum page limit while paginating permission recipients',
    );
  }

  onModuleDestroy(): void {
    this.rpc.close();
  }
}
