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
  readonly locales: readonly string[];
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
  // Report every bad key at once; messages name keys only, never values.
  const errors: string[] = [];
  const check = <T>(read: () => T): T => {
    try {
      return read();
    } catch (error) {
      if (!(error instanceof NotificationConfigError)) throw error;
      errors.push(error.message);
      return undefined as T; // never returned to callers: errors throw below
    }
  };
  const required = (key: string) => check(() => readRequired(env, key));
  const text = (key: string, fallback: string) =>
    check(() => readNonEmptyWithFallback(env, key, fallback));
  const int = (key: string, fallback: number, min: number, max: number) =>
    check(() => readIntWithFallback(env, key, fallback, min, max));

  // Read by the database and RabbitMQ libraries; checked here so they are named too.
  required('MONGODB_URI');
  required('RABBITMQ_URI');

  const authorizationService = check(() =>
    readOptionalNonEmpty(env, 'AUTHORIZATION_SERVICE'),
  );
  const registryUrl = check(() =>
    validateHttpUrl(
      readNonEmptyWithFallback(env, 'REGISTRY_URL', 'http://localhost:8500'),
      'REGISTRY_URL',
    ),
  );
  const centrifugoApiUrl = check(() =>
    validateHttpUrl(
      readRequired(env, 'CENTRIFUGO_API_URL'),
      'CENTRIFUGO_API_URL',
    ),
  );

  const centrifugoChannelPrefix = check(() => {
    const prefix = readNonEmptyWithFallback(
      env,
      'CENTRIFUGO_CHANNEL_PREFIX',
      '#',
    );
    if (!isValidCentrifugoChannelPrefix(prefix)) {
      throw new NotificationConfigError(
        'CENTRIFUGO_CHANNEL_PREFIX must match /^(?:[a-zA-Z0-9_-]+:)?#$/',
      );
    }
    return prefix;
  });

  const config: NotificationConfig = {
    notificationCollection: text('NOTIFICATION_COLLECTION', 'notifications'),
    rabbitmqQueue: text('RABBITMQ_QUEUE', 'w-notification'),
    rabbitmqExchange: required('RABBITMQ_EXCHANGE'),
    registryUrl,
    templatesPath: required('NOTIFICATION_TEMPLATES_PATH'),
    rulesPath: required('NOTIFICATION_RULES_PATH'),
    locales: check(() => {
      const raw = readOptionalNonEmpty(env, 'NOTIFICATION_LOCALES');
      if (!raw) return [];
      const locales = raw.split(',').map((locale) => locale.trim());
      if (
        locales.some((locale) => !/^[a-zA-Z0-9_-]{1,35}$/.test(locale)) ||
        new Set(locales).size !== locales.length
      )
        throw new NotificationConfigError(
          'NOTIFICATION_LOCALES must contain unique locale identifiers',
        );
      return locales;
    }),
    ...(authorizationService !== undefined ? { authorizationService } : {}),
    permissionListPattern: text(
      'PERMISSION_LIST_PATTERN',
      'authorization.users.listByPermission',
    ),
    permissionExpansionTimeoutMs: int(
      'PERMISSION_EXPANSION_TIMEOUT_MS',
      DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
      100,
      55_000,
    ),
    maxRecipients: int(
      'NOTIFICATION_MAX_RECIPIENTS',
      DEFAULT_MAX_RECIPIENTS,
      1,
      100_000,
    ),
    centrifugoApiUrl,
    centrifugoApiKey: required('CENTRIFUGO_API_KEY'),
    centrifugoChannelPrefix,
    centrifugoTimeoutMs: int('CENTRIFUGO_TIMEOUT_MS', 2000, 50, 60_000),
    centrifugoMaxRetries: int('CENTRIFUGO_MAX_RETRIES', 2, 0, 10),
    centrifugoRetryDelayMs: int('CENTRIFUGO_RETRY_DELAY_MS', 150, 0, 30_000),
  };
  if (errors.length > 0) {
    throw new NotificationConfigError(errors.join('; '));
  }
  return config;
}
