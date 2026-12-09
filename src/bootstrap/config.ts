import { isValidCentrifugoChannelPrefix } from '../domain/models/user-id';
import { NotificationConfigError } from '../domain/templates/template-engine';

export const DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS = 20_000;
export const DEFAULT_MAX_RECIPIENTS = 5_000;

export interface NotificationConfig {
  readonly notificationCollection: string;
  readonly rabbitmqQueue: string;
  readonly rabbitmqExchange: string;
  readonly registryUrl: string;
  readonly templatesPath: string;
  readonly rulesPath: string;
  readonly authorizationService?: string;
  readonly permissionListPattern: string;
  /**
   * Total time budget (ms) for paginated permission-recipient RPC expansion inside an open
   * MongoDB inbox transaction so slow RPCs abort before MongoDB's 60s transactionLifetimeLimitSeconds.
   */
  readonly permissionExpansionTimeoutMs: number;
  /**
   * Maximum distinct recipients allowed for a single notification event so unbounded role/permission
   * expansions fail fast (NonRetryableError) instead of creating oversized MongoDB transactions.
   */
  readonly maxRecipients: number;
  readonly centrifugoApiUrl: string;
  readonly centrifugoApiKey: string;
  readonly centrifugoChannelPrefix: string;
  readonly centrifugoTimeoutMs: number;
  readonly centrifugoMaxRetries: number;
  readonly centrifugoRetryDelayMs: number;
}

function readRequired(
  env: Record<string, string | undefined>,
  key: string,
): string {
  const raw = env[key];
  if (raw === undefined || raw.trim().length === 0) {
    throw new NotificationConfigError(`${key} must be a non-empty string`);
  }
  return raw.trim();
}

function readOptionalNonEmpty(
  env: Record<string, string | undefined>,
  key: string,
): string | undefined {
  const raw = env[key];
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new NotificationConfigError(`${key} must be a non-empty string`);
  }
  return trimmed;
}

function readNonEmptyWithFallback(
  env: Record<string, string | undefined>,
  key: string,
  fallback: string,
): string {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new NotificationConfigError(`${key} must be a non-empty string`);
  }
  return trimmed;
}

function readIntWithFallback(
  env: Record<string, string | undefined>,
  key: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[key];
  if (raw === undefined) return fallback;
  const trimmed = raw.trim();
  if (!/^-?\d+$/.test(trimmed)) {
    throw new NotificationConfigError(`${key} must be an integer`);
  }
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new NotificationConfigError(
      `${key} must be an integer between ${min} and ${max}`,
    );
  }
  return value;
}

function validateHttpUrl(raw: string, key: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new NotificationConfigError(`${key} must be a valid HTTP(S) URL`);
  }
  if (
    (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  ) {
    throw new NotificationConfigError(
      `${key} must be a plain HTTP(S) URL without credentials, query, or hash`,
    );
  }
  return raw.replace(/\/+$/, '');
}

export function resolveNotificationConfig(
  env: Record<string, string | undefined> = process.env,
): NotificationConfig {
  const authorizationService = readOptionalNonEmpty(
    env,
    'AUTHORIZATION_SERVICE',
  );
  const registryUrl = validateHttpUrl(
    readNonEmptyWithFallback(env, 'REGISTRY_URL', 'http://localhost:8500'),
    'REGISTRY_URL',
  );
  const centrifugoApiUrl = validateHttpUrl(
    readRequired(env, 'CENTRIFUGO_API_URL'),
    'CENTRIFUGO_API_URL',
  );

  const centrifugoChannelPrefix = readNonEmptyWithFallback(
    env,
    'CENTRIFUGO_CHANNEL_PREFIX',
    '#',
  );
  if (!isValidCentrifugoChannelPrefix(centrifugoChannelPrefix)) {
    throw new NotificationConfigError(
      'CENTRIFUGO_CHANNEL_PREFIX must match /^(?:[a-zA-Z0-9_-]+:)?#$/',
    );
  }

  return {
    notificationCollection: readNonEmptyWithFallback(
      env,
      'NOTIFICATION_COLLECTION',
      'notifications',
    ),
    rabbitmqQueue: readNonEmptyWithFallback(
      env,
      'RABBITMQ_QUEUE',
      'w-notification',
    ),
    rabbitmqExchange: readRequired(env, 'RABBITMQ_EXCHANGE'),
    registryUrl,
    templatesPath: readRequired(env, 'NOTIFICATION_TEMPLATES_PATH'),
    rulesPath: readRequired(env, 'NOTIFICATION_RULES_PATH'),
    ...(authorizationService !== undefined ? { authorizationService } : {}),
    permissionListPattern: readNonEmptyWithFallback(
      env,
      'PERMISSION_LIST_PATTERN',
      'authorization.users.listByPermission',
    ),
    permissionExpansionTimeoutMs: readIntWithFallback(
      env,
      'PERMISSION_EXPANSION_TIMEOUT_MS',
      DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
      100,
      55_000,
    ),
    maxRecipients: readIntWithFallback(
      env,
      'NOTIFICATION_MAX_RECIPIENTS',
      DEFAULT_MAX_RECIPIENTS,
      1,
      100_000,
    ),
    centrifugoApiUrl,
    centrifugoApiKey: readRequired(env, 'CENTRIFUGO_API_KEY'),
    centrifugoChannelPrefix,
    centrifugoTimeoutMs: readIntWithFallback(
      env,
      'CENTRIFUGO_TIMEOUT_MS',
      2000,
      50,
      60_000,
    ),
    centrifugoMaxRetries: readIntWithFallback(
      env,
      'CENTRIFUGO_MAX_RETRIES',
      2,
      0,
      10,
    ),
    centrifugoRetryDelayMs: readIntWithFallback(
      env,
      'CENTRIFUGO_RETRY_DELAY_MS',
      150,
      0,
      30_000,
    ),
  };
}
