import 'reflect-metadata';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { AppModule } from './app.module';

describe('AppModule.forRoot configuration', () => {
  const savedEnv = { ...process.env };
  const keys = [
    'MONGODB_URI',
    'RABBITMQ_URI',
    'RABBITMQ_EXCHANGE',
    'NOTIFICATION_TEMPLATES_PATH',
    'NOTIFICATION_RULES_PATH',
    'CENTRIFUGO_API_URL',
    'CENTRIFUGO_API_KEY',
  ];
  let dir: string;

  beforeEach(() => {
    // nx preloads this project's .env, which would win over the file under test.
    process.env = {};
    dir = mkdtempSync(join(tmpdir(), 'w-notification-env-'));
    jest.spyOn(process, 'cwd').mockReturnValue(dir);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.env = { ...savedEnv };
    rmSync(dir, { recursive: true, force: true });
  });

  it('names every missing and invalid key', async () => {
    writeFileSync(join(dir, '.env'), 'CENTRIFUGO_TIMEOUT_MS=soon\n');
    const error: Error = await AppModule.forRoot().then(
      () => new Error('expected a failure'),
      (cause: Error) => cause,
    );
    for (const key of [...keys, 'CENTRIFUGO_TIMEOUT_MS']) {
      expect(error.message).toContain(key);
    }
    expect(error.message).not.toContain('soon');
  });

  it('loads .env before validating it', async () => {
    const config = resolve(__dirname, '../config');
    writeFileSync(
      join(dir, '.env'),
      [
        'MONGODB_URI=mongodb://localhost:27017/test',
        'RABBITMQ_URI=amqp://localhost:5672',
        'RABBITMQ_EXCHANGE=pm.events',
        `NOTIFICATION_TEMPLATES_PATH=${join(config, 'templates.example.json')}`,
        `NOTIFICATION_RULES_PATH=${join(config, 'rules.example.json')}`,
        'AUTHORIZATION_SERVICE=w-authorization',
        'CENTRIFUGO_API_URL=http://localhost:8000/api',
        'CENTRIFUGO_API_KEY=key',
      ].join('\n'),
    );
    await expect(AppModule.forRoot()).resolves.toMatchObject({
      module: AppModule,
    });
  });
});
