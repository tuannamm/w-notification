import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import type { EventActor } from '@lib-infrastructure/core';
import {
  DEFAULT_MAX_RECIPIENTS,
  DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
  type NotificationConfig,
} from '../../bootstrap/config';
import {
  NOTIFICATION_CONFIG,
  PERMISSION_RECIPIENTS_CLIENT,
} from '../../bootstrap/tokens';
import { isValidUserId } from '../../domain/models/user-id';
import {
  MaxRecipientsExceededError,
  PermissionExpansionTimeoutError,
} from '../../infrastructure/rpc/permission-recipients.client';
import type { PermissionRecipientsPort } from '../ports/notification.ports';

export type RecipientExpansionErrorReason =
  | 'invalid-recipient-field'
  | 'invalid-actor-id'
  | 'max-recipients-exceeded';

export class RecipientExpansionError extends Error {
  constructor(
    readonly reason: RecipientExpansionErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'RecipientExpansionError';
  }
}

export interface ExpandRecipientsInput {
  readonly explicitUserIds: readonly string[];
  readonly permissions: readonly string[];
  readonly excludeActor: boolean;
  readonly actor: EventActor;
  readonly deadlineMs?: number;
  readonly maxRecipients?: number;
}

/**
 * Resolves and deduplicates notification recipients while enforcing identifier safety,
 * total expansion time budget (below MongoDB's 60s transaction limit), and recipient cap.
 */
@Injectable()
export class RecipientExpander {
  private readonly logger: Pick<Logger, 'warn'>;
  private readonly now: () => number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultMaxRecipients: number;

  constructor(
    @Optional()
    @Inject(PERMISSION_RECIPIENTS_CLIENT)
    private readonly permissionRecipients?: PermissionRecipientsPort,
    @Optional()
    @Inject(NOTIFICATION_CONFIG)
    config?: Pick<
      NotificationConfig,
      'permissionExpansionTimeoutMs' | 'maxRecipients'
    >,
    @Optional()
    deps: {
      logger?: Pick<Logger, 'warn'>;
      now?: () => number;
    } = {},
  ) {
    this.defaultTimeoutMs =
      config?.permissionExpansionTimeoutMs ??
      DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS;
    this.defaultMaxRecipients = config?.maxRecipients ?? DEFAULT_MAX_RECIPIENTS;
    this.logger = deps.logger ?? new Logger(RecipientExpander.name);
    this.now = deps.now ?? (() => Date.now());
  }

  async expand(input: ExpandRecipientsInput): Promise<readonly string[]> {
    const deadlineMs = input.deadlineMs ?? this.now() + this.defaultTimeoutMs;
    const maxRecipients = input.maxRecipients ?? this.defaultMaxRecipients;

    let excludedActorId: string | undefined;
    if (input.excludeActor && input.actor.type === 'user') {
      const trimmedActorId =
        typeof input.actor.id === 'string' ? input.actor.id.trim() : '';
      if (!isValidUserId(trimmedActorId)) {
        throw new RecipientExpansionError(
          'invalid-actor-id',
          'Actor userId is invalid',
        );
      }
      excludedActorId = trimmedActorId;
    }

    const seen = new Set<string>();
    const ordered: string[] = [];

    const addValidatedUser = (userId: string): void => {
      if (excludedActorId !== undefined && userId === excludedActorId) {
        return;
      }
      if (seen.has(userId)) {
        return;
      }
      seen.add(userId);
      ordered.push(userId);
      if (ordered.length > maxRecipients) {
        throw new RecipientExpansionError(
          'max-recipients-exceeded',
          'Recipient count exceeded maximum allowed per event',
        );
      }
    };

    for (const rawId of input.explicitUserIds) {
      if (!isValidUserId(rawId)) {
        throw new RecipientExpansionError(
          'invalid-recipient-field',
          'Explicit recipient userId is invalid',
        );
      }
      addValidatedUser(rawId);
    }

    const uniquePermissions = new Set(input.permissions);
    let skippedRpcInvalid = 0;

    for (const permission of uniquePermissions) {
      if (!this.permissionRecipients) {
        throw new Error(
          'Permission recipients client is not configured for permission-based rules',
        );
      }
      if (this.now() >= deadlineMs) {
        throw new PermissionExpansionTimeoutError();
      }

      let expanded: readonly string[];
      try {
        expanded = await this.permissionRecipients.listUserIdsByPermission(
          permission,
          { deadlineMs, maxRecipients },
        );
      } catch (error) {
        if (error instanceof MaxRecipientsExceededError) {
          throw new RecipientExpansionError(
            'max-recipients-exceeded',
            error.message,
          );
        }
        throw error;
      }

      for (const rawId of expanded) {
        if (!isValidUserId(rawId)) {
          skippedRpcInvalid++;
          continue;
        }
        addValidatedUser(rawId);
      }
    }

    if (skippedRpcInvalid > 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'invalid_permission_recipient_skipped',
          reason: 'invalid_user_id',
          skippedCount: skippedRpcInvalid,
        }),
      );
    }

    return ordered;
  }
}
