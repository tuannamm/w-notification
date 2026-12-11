import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadRulesFromFile } from '../domain/rules/rule-engine';
import {
  NotificationConfigError,
  loadTemplatesFromFile,
} from '../domain/templates/template-engine';
import {
  DEFAULT_MAX_RECIPIENTS,
  DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
  resolveNotificationConfig,
} from './config';

describe('resolveNotificationConfig', () => {
  const baseEnv: Record<string, string | undefined> = {
    MONGODB_URI: 'mongodb://localhost:27017/test',
    RABBITMQ_URI: 'amqp://localhost:5672',
    RABBITMQ_EXCHANGE: 'events.bus',
    NOTIFICATION_TEMPLATES_PATH: '/tmp/templates.json',
    NOTIFICATION_RULES_PATH: '/tmp/rules.json',
    CENTRIFUGO_API_URL: 'http://localhost:8000/api/',
    CENTRIFUGO_API_KEY: 'secret-api-key',
  };

  it('resolves defaults and trims values cleanly', () => {
    const cfg = resolveNotificationConfig(baseEnv);
    expect(cfg).toEqual({
      locales: [],
      notificationCollection: 'notifications',
      rabbitmqQueue: 'w-notification',
      rabbitmqExchange: 'events.bus',
      registryUrl: 'http://localhost:8500',
      templatesPath: '/tmp/templates.json',
      rulesPath: '/tmp/rules.json',
      permissionListPattern: 'authorization.users.listByPermission',
      permissionExpansionTimeoutMs: DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
      maxRecipients: DEFAULT_MAX_RECIPIENTS,
      centrifugoApiUrl: 'http://localhost:8000/api',
      centrifugoApiKey: 'secret-api-key',
      centrifugoChannelPrefix: '#',
      centrifugoTimeoutMs: 2000,
      centrifugoMaxRetries: 2,
      centrifugoRetryDelayMs: 150,
    });
  });

  it('reads custom env overrides including authorizationService, channel prefix, and expansion bounds', () => {
    const cfg = resolveNotificationConfig({
      ...baseEnv,
      NOTIFICATION_COLLECTION: 'custom_notifs',
      RABBITMQ_QUEUE: 'custom-queue',
      AUTHORIZATION_SERVICE: 'custom-authz',
      PERMISSION_LIST_PATTERN: 'authz.list',
      PERMISSION_EXPANSION_TIMEOUT_MS: '15000',
      NOTIFICATION_MAX_RECIPIENTS: '250',
      CENTRIFUGO_CHANNEL_PREFIX: 'personal:#',
      CENTRIFUGO_TIMEOUT_MS: '5000',
      CENTRIFUGO_MAX_RETRIES: '4',
      CENTRIFUGO_RETRY_DELAY_MS: '250',
    });

    expect(cfg.notificationCollection).toBe('custom_notifs');
    expect(cfg.rabbitmqQueue).toBe('custom-queue');
    expect(cfg.authorizationService).toBe('custom-authz');
    expect(cfg.permissionListPattern).toBe('authz.list');
    expect(cfg.permissionExpansionTimeoutMs).toBe(15000);
    expect(cfg.maxRecipients).toBe(250);
    expect(cfg.centrifugoChannelPrefix).toBe('personal:#');
    expect(cfg.centrifugoTimeoutMs).toBe(5000);
    expect(cfg.centrifugoMaxRetries).toBe(4);
    expect(cfg.centrifugoRetryDelayMs).toBe(250);
  });

  it.each([
    ['missing RABBITMQ_EXCHANGE', { ...baseEnv, RABBITMQ_EXCHANGE: undefined }],
    [
      'missing NOTIFICATION_TEMPLATES_PATH',
      { ...baseEnv, NOTIFICATION_TEMPLATES_PATH: '' },
    ],
    [
      'missing NOTIFICATION_RULES_PATH',
      { ...baseEnv, NOTIFICATION_RULES_PATH: '   ' },
    ],
    [
      'missing CENTRIFUGO_API_URL',
      { ...baseEnv, CENTRIFUGO_API_URL: undefined },
    ],
    [
      'URL with credentials',
      { ...baseEnv, CENTRIFUGO_API_URL: 'http://user:pass@localhost:8000' },
    ],
    [
      'missing CENTRIFUGO_API_KEY',
      { ...baseEnv, CENTRIFUGO_API_KEY: undefined },
    ],
    [
      'prefix without trailing #',
      { ...baseEnv, CENTRIFUGO_CHANNEL_PREFIX: 'notifications:' },
    ],
    [
      'prefix with extra chars after #',
      { ...baseEnv, CENTRIFUGO_CHANNEL_PREFIX: '#bad' },
    ],
    [
      'prefix with multiple colons',
      { ...baseEnv, CENTRIFUGO_CHANNEL_PREFIX: 'a:b:#' },
    ],
    [
      'prefix with space',
      { ...baseEnv, CENTRIFUGO_CHANNEL_PREFIX: 'personal: #' },
    ],
    ['blank AUTHORIZATION_SERVICE', { ...baseEnv, AUTHORIZATION_SERVICE: ' ' }],
    [
      'too small PERMISSION_EXPANSION_TIMEOUT_MS',
      { ...baseEnv, PERMISSION_EXPANSION_TIMEOUT_MS: '50' },
    ],
    [
      'excessive PERMISSION_EXPANSION_TIMEOUT_MS',
      { ...baseEnv, PERMISSION_EXPANSION_TIMEOUT_MS: '60000' },
    ],
    [
      'zero NOTIFICATION_MAX_RECIPIENTS',
      { ...baseEnv, NOTIFICATION_MAX_RECIPIENTS: '0' },
    ],
    [
      'invalid CENTRIFUGO_MAX_RETRIES',
      { ...baseEnv, CENTRIFUGO_MAX_RETRIES: '-1' },
    ],
  ])('rejects invalid config (%s)', (_label, env) => {
    expect(() => resolveNotificationConfig(env)).toThrow(
      NotificationConfigError,
    );
  });

  it('ships generic standalone .env.example pointing to internal example configs', () => {
    const repoRoot = resolve(__dirname, '../..');
    const envRaw = readFileSync(resolve(repoRoot, '.env.example'), 'utf8');
    expect(envRaw).not.toMatch(
      /project-management|pm\.events|w-authorization|\.\.\/\.\.\/config/,
    );

    const envMap: Record<string, string> = {};
    for (const line of envRaw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        envMap[trimmed.slice(0, eqIdx)] = trimmed.slice(eqIdx + 1);
      }
    }

    const cfg = resolveNotificationConfig(envMap);
    const tplPath = resolve(repoRoot, cfg.templatesPath);
    const rulesPath = resolve(repoRoot, cfg.rulesPath);
    const templates = loadTemplatesFromFile(tplPath);
    const rules = loadRulesFromFile(rulesPath, templates);
    expect(templates.size).toBeGreaterThan(0);
    expect(rules.length).toBeGreaterThan(0);
  });
});
