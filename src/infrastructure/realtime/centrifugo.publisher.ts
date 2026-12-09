import { Injectable, Logger } from '@nestjs/common';
import { toSafeErrorSummary } from '@lib-infrastructure/core';
import type {
  NotificationRealtimePublisherPort,
  RealtimePublishItem,
} from '../../application/ports/notification.ports';
import type { NotificationRealtimeEvent } from '../../domain/models/notification';
import {
  isValidCentrifugoChannelPrefix,
  isValidUserId,
} from '../../domain/models/user-id';
import { NotificationConfigError } from '../../domain/templates/template-engine';

const BATCH_CHUNK_SIZE = 100;
const CENTRIFUGO_INTERNAL_ERROR_CODE = 100;

export interface CentrifugoPublisherOptions {
  readonly apiUrl: string;
  readonly apiKey: string;
  readonly channelPrefix: string;
  readonly timeoutMs: number;
  readonly maxRetries: number;
  readonly retryDelayMs: number;
}

interface CentrifugoApiError {
  readonly code?: unknown;
  readonly message?: unknown;
}

interface CentrifugoPublishResponse {
  readonly error?: CentrifugoApiError;
  readonly result?: unknown;
}

interface CentrifugoBatchReply {
  readonly error?: CentrifugoApiError;
  readonly publish?: unknown;
}

interface CentrifugoBatchResponse {
  readonly error?: CentrifugoApiError;
  readonly replies?: readonly CentrifugoBatchReply[];
}

class CentrifugoTransportError extends Error {
  readonly statusCode?: number;
  readonly retryable: boolean;

  constructor(options: {
    name?: string;
    statusCode?: number;
    retryable: boolean;
  }) {
    super('Centrifugo HTTP API request failed');
    this.name = options.name ?? 'Error';
    this.statusCode = options.statusCode;
    this.retryable = options.retryable;
  }
}

function normalizeApiBase(rawUrl: string): string {
  const trimmed = rawUrl.replace(/\/+$/, '');
  return trimmed.endsWith('/api') ? trimmed : `${trimmed}/api`;
}

function isRetryableHttpStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

function isRetryableCentrifugoCode(code: unknown): boolean {
  return code === CENTRIFUGO_INTERNAL_ERROR_CODE;
}

function isRetryableError(error: unknown): boolean {
  if (error instanceof CentrifugoTransportError) {
    return error.retryable;
  }
  return true;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

@Injectable()
export class CentrifugoRealtimePublisher
  implements NotificationRealtimePublisherPort
{
  private readonly apiBase: string;
  private readonly apiKey: string;
  private readonly channelPrefix: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly retryDelayMs: number;
  private readonly fetcher: typeof fetch;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly logger: Pick<Logger, 'warn'>;

  constructor(
    options: CentrifugoPublisherOptions,
    deps: {
      fetch?: typeof fetch;
      sleep?: (ms: number) => Promise<void>;
      logger?: Pick<Logger, 'warn'>;
    } = {},
  ) {
    if (!isValidCentrifugoChannelPrefix(options.channelPrefix)) {
      throw new NotificationConfigError(
        'CENTRIFUGO_CHANNEL_PREFIX must match /^(?:[a-zA-Z0-9_-]+:)?#$/',
      );
    }
    this.apiBase = normalizeApiBase(options.apiUrl);
    this.apiKey = options.apiKey;
    this.channelPrefix = options.channelPrefix;
    this.timeoutMs = options.timeoutMs;
    this.maxRetries = options.maxRetries;
    this.retryDelayMs = options.retryDelayMs;
    this.fetcher = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? defaultSleep;
    this.logger = deps.logger ?? new Logger(CentrifugoRealtimePublisher.name);
  }

  channelForUser(userId: string): string {
    if (!isValidUserId(userId)) {
      throw new Error('Invalid notification recipient userId');
    }
    return `${this.channelPrefix}${userId}`;
  }

  async publishToUser(
    userId: string,
    event: NotificationRealtimeEvent,
  ): Promise<void> {
    if (!isValidUserId(userId)) {
      this.logger.warn(
        JSON.stringify({
          event: 'centrifugo_publish_skipped',
          kind: event.kind,
          reason: 'invalid_user_id',
        }),
      );
      return;
    }
    const url = `${this.apiBase}/publish`;
    const body = JSON.stringify({
      channel: this.channelForUser(userId),
      data: event,
    });
    const maxAttempts = 1 + this.maxRetries;
    let lastError: unknown;
    let attempts = 0;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      try {
        const parsed = await this.postJson<CentrifugoPublishResponse>(
          url,
          body,
        );
        if (parsed?.error) {
          const code =
            typeof parsed.error.code === 'number' &&
            Number.isSafeInteger(parsed.error.code)
              ? parsed.error.code
              : undefined;
          throw new CentrifugoTransportError({
            statusCode: code,
            retryable: isRetryableCentrifugoCode(code),
          });
        }
        return;
      } catch (error) {
        lastError = error;
        if (!isRetryableError(error) || attempt >= maxAttempts) {
          break;
        }
        if (this.retryDelayMs > 0) {
          await this.sleep(this.retryDelayMs * attempt);
        }
      }
    }

    this.logSafeFailure(event.kind, attempts, lastError);
  }

  async publishBatch(items: readonly RealtimePublishItem[]): Promise<void> {
    if (items.length === 0) {
      return;
    }

    const validItems: RealtimePublishItem[] = [];
    let skippedCount = 0;
    for (const item of items) {
      if (!isValidUserId(item.userId)) {
        skippedCount++;
        continue;
      }
      validItems.push(item);
    }

    if (skippedCount > 0) {
      this.logger.warn(
        JSON.stringify({
          event: 'centrifugo_publish_skipped',
          kind: items[0].event.kind,
          reason: 'invalid_user_id',
          skippedCount,
        }),
      );
    }

    if (validItems.length === 0) {
      return;
    }
    if (validItems.length === 1) {
      await this.publishToUser(validItems[0].userId, validItems[0].event);
      return;
    }

    for (let offset = 0; offset < validItems.length; offset += BATCH_CHUNK_SIZE) {
      const chunk = validItems.slice(offset, offset + BATCH_CHUNK_SIZE);
      await this.publishBatchChunk(chunk);
    }
  }

  private async publishBatchChunk(
    chunk: readonly RealtimePublishItem[],
  ): Promise<void> {
    const url = `${this.apiBase}/batch`;
    const maxAttempts = 1 + this.maxRetries;
    let pending: readonly RealtimePublishItem[] = chunk;
    let lastError: unknown;
    let attempts = 0;
    const primaryKind = chunk[0]?.event.kind ?? 'created';

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      attempts = attempt;
      const body = JSON.stringify({
        commands: pending.map((item) => ({
          publish: {
            channel: this.channelForUser(item.userId),
            data: item.event,
          },
        })),
      });

      try {
        const parsed = await this.postJson<CentrifugoBatchResponse>(url, body);
        if (parsed?.error) {
          const code =
            typeof parsed.error.code === 'number' &&
            Number.isSafeInteger(parsed.error.code)
              ? parsed.error.code
              : undefined;
          throw new CentrifugoTransportError({
            statusCode: code,
            retryable: isRetryableCentrifugoCode(code),
          });
        }

        if (
          !Array.isArray(parsed?.replies) ||
          parsed.replies.length !== pending.length
        ) {
          throw new CentrifugoTransportError({
            name: 'SyntaxError',
            retryable: true,
          });
        }

        const retryableFailures: RealtimePublishItem[] = [];
        let nonRetryableError: CentrifugoTransportError | undefined;
        let retryableError: CentrifugoTransportError | undefined;

        for (let i = 0; i < parsed.replies.length; i++) {
          const reply = parsed.replies[i];
          if (reply?.error) {
            const code =
              typeof reply.error.code === 'number' &&
              Number.isSafeInteger(reply.error.code)
                ? reply.error.code
                : undefined;
            const err = new CentrifugoTransportError({
              statusCode: code,
              retryable: isRetryableCentrifugoCode(code),
            });
            if (err.retryable) {
              retryableFailures.push(pending[i]);
              retryableError = err;
            } else {
              nonRetryableError = err;
            }
          }
        }

        if (nonRetryableError) {
          this.logSafeFailure(primaryKind, attempts, nonRetryableError);
        }

        if (retryableFailures.length === 0) {
          return;
        }

        pending = retryableFailures;
        lastError = retryableError;
        if (attempt >= maxAttempts) {
          break;
        }
        if (this.retryDelayMs > 0) {
          await this.sleep(this.retryDelayMs * attempt);
        }
      } catch (error) {
        lastError = error;
        if (!isRetryableError(error) || attempt >= maxAttempts) {
          break;
        }
        if (this.retryDelayMs > 0) {
          await this.sleep(this.retryDelayMs * attempt);
        }
      }
    }

    this.logSafeFailure(primaryKind, attempts, lastError);
  }

  private async postJson<T>(url: string, body: string): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetcher(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-api-key': this.apiKey,
        },
        body,
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new CentrifugoTransportError({
          statusCode: response.status,
          retryable: isRetryableHttpStatus(response.status),
        });
      }

      const text = await response.text();
      if (!text.trim()) {
        return {} as T;
      }
      return JSON.parse(text) as T;
    } catch (error) {
      if (error instanceof CentrifugoTransportError) {
        throw error;
      }
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError')
      ) {
        throw new CentrifugoTransportError({
          name: 'TimeoutError',
          retryable: true,
        });
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  private logSafeFailure(
    kind: NotificationRealtimeEvent['kind'],
    attempts: number,
    error: unknown,
  ): void {
    this.logger.warn(
      JSON.stringify({
        event: 'centrifugo_publish_failed',
        kind,
        attempts,
        error: toSafeErrorSummary(error),
      }),
    );
  }
}
