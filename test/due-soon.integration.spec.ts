import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server as HttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Transport, type MicroserviceOptions } from '@nestjs/microservices';
import * as amqp from 'amqplib';
import type { Collection, Connection } from 'mongoose';
import { getDatabaseConnectionToken } from '@lib-infrastructure/database';
import { INBOX_COLLECTION } from '@lib-infrastructure/events';
import {
  acquireTestInfra,
  createTestIndexes,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import { startFakeJwks, type FakeJwks } from '@lib-infrastructure/keycloak/testing';
import { RabbitMQService, startRabbitMQ, type RmqEvent } from '@lib-infrastructure/rabbitmq';
import { AppModule } from '../src/app.module';
import { CentrifugoTestClient } from '../src/testing';
import { NOTIFICATION_TEST_INDEXES } from './index-specs';

const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function freePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

async function until<T>(
  fn: () =>
    | Promise<T | false | null | undefined>
    | T
    | false
    | null
    | undefined,
  timeoutMs = 15_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await fn();
    if (result) return result;
    await delay(40);
  }
  throw new Error('Condition not reached before deadline');
}

const FALLBACK_TEMPLATES = {
  vi: {
    'task.due_soon': {
      title: 'Task sắp đến hạn',
      body: '{{taskKey}} “{{title}}” còn {{daysLeft}} ngày đến hạn ({{dueDate}})',
      format: {
        dueDate: {
          type: 'date',
          style: 'dd/MM',
        },
      },
    },
  },
  en: {
    'task.due_soon': {
      title: 'Task due soon',
      body: '{{taskKey}} “{{title}}” is due in {{daysLeft}} ({{dueDate}})',
      format: {
        daysLeft: {
          type: 'plural',
          locale: 'en',
          one: '{{value}} day',
          other: '{{value}} days',
        },
        dueDate: {
          type: 'date',
          locale: 'en',
          style: 'monthDay',
        },
      },
    },
  },
};

const FALLBACK_RULES = [
  {
    event: 'task.due_soon',
    version: 1,
    recipients: [
      {
        fromField: 'data.assigneeId',
        when: [{ field: 'data.assigneeId', exists: true }],
      },
      {
        fromField: 'data.managerId',
        when: [{ field: 'data.managerId', exists: true }],
      },
    ],
    excludeActor: false,
    template: 'task.due_soon',
    params: {
      taskKey: 'data.taskKey',
      title: 'data.title',
      dueDate: 'data.dueDate',
      daysLeft: 'data.daysLeft',
    },
    link: {
      type: 'task',
      id: 'data.taskId',
    },
  },
];

describe('w-notification task.due_soon integration', () => {
  const savedEnv = { ...process.env };
  const suffix = randomUUID().slice(0, 8);
  const prefix = process.env.TEST_CONTAINER_PREFIX?.trim() || 'ndue';
  const tag = `${prefix}-${suffix}`;
  const exchange = `events.${tag}`;
  const queue = `w-notification.${tag}`;
  const dlx = `${queue}.dlx`;
  const dlq = `${queue}.dlq`;
  const collectionName = `notifications_${tag}`;
  const audience = 'test-client';

  let auth: FakeJwks | undefined;
  let infra: TestInfraScope | undefined;
  let tempDir: string | undefined;
  let centrifugoWsUrl = '';
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.Channel | undefined;
  let registryServer: HttpServer | undefined;
  let notificationApp: INestApplication | undefined;
  let rabbitService: RabbitMQService;
  let dbConn: Connection;
  let notificationsCol: Collection;
  let inboxCol: Collection;
  const openClients: CentrifugoTestClient[] = [];
  const registeredServices: Array<{ service: string; patterns: string[] }> = [];

  async function openSubscribedClient(
    userId: string,
  ): Promise<CentrifugoTestClient> {
    const client = new CentrifugoTestClient(centrifugoWsUrl);
    openClients.push(client);
    await client.connect(auth!.signToken({ sub: userId }));
    const sub = await client.subscribe(`#${userId}`);
    expect(sub.error).toBeUndefined();
    return client;
  }

  function makeDueSoonEvent(
    eventId: string,
    overrides: Record<string, unknown> = {},
  ): RmqEvent {
    return {
      id: eventId,
      type: 'task',
      action: 'due_soon',
      version: 1,
      source: 'w-resource-management',
      occurredAt: new Date().toISOString(),
      correlationId: `corr-${eventId}`,
      actor: { type: 'system', id: 'w-resource-management' },
      data: {
        taskId: `task-${randomUUID().slice(0, 8)}`,
        taskKey: 'PRJ-12',
        title: 'Hoàn thiện API',
        projectId: 'proj-1',
        projectName: 'Alpha',
        dueDate: '2026-12-15',
        daysLeft: 2,
        assigneeId: null,
        managerId: null,
        ...overrides,
      },
    };
  }

  beforeAll(async () => {
    const repoConfigDir = resolve(__dirname, '../../../config/w-notification');
    const repoTemplatesPath = join(repoConfigDir, 'templates.json');
    const repoRulesPath = join(repoConfigDir, 'rules.json');

    let templatesPath = repoTemplatesPath;
    let rulesPath = repoRulesPath;
    if (!existsSync(repoTemplatesPath) || !existsSync(repoRulesPath)) {
      tempDir = mkdtempSync(join(tmpdir(), `${tag}-cfg-`));
      templatesPath = join(tempDir, 'templates.json');
      rulesPath = join(tempDir, 'rules.json');
      writeFileSync(templatesPath, JSON.stringify(FALLBACK_TEMPLATES));
      writeFileSync(rulesPath, JSON.stringify(FALLBACK_RULES));
    }

    auth = await startFakeJwks({ host: '0.0.0.0', audience });
    const dockerJwks = new URL(auth.jwksUrl);
    dockerJwks.hostname = 'host.docker.internal';

    infra = await acquireTestInfra({
      project: 'w-notification',
      suite: 'due-soon-integration',
      services: ['mongo', 'rabbitmq', 'centrifugo'],
      centrifugo: {
        jwksUrl: dockerJwks.toString(),
        issuer: auth.issuer,
        audience,
      },
    });

    const mongoUri = infra.mongo!.uri;
    const rabbitUri = infra.rabbitmq!.uri;
    const centrifugoHttpBase = infra.centrifugo!.httpUrl;
    const centrifugoApiKey = infra.centrifugo!.apiKey;
    centrifugoWsUrl = infra.centrifugo!.wsUrl;

    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createChannel();
    amqpChannel.on('error', () => undefined);

    const registryPort = await freePort();
    registryServer = createHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/snapshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ instances: [] }));
        return;
      }
      if (req.method === 'PUT' && req.url?.startsWith('/v1/instances/')) {
        let body = '';
        req.on('data', (chunk) => {
          body += String(chunk);
        });
        req.on('end', () => {
          try {
            const parsed = JSON.parse(body) as {
              service?: string;
              patterns?: string[];
            };
            if (parsed.service && Array.isArray(parsed.patterns)) {
              registeredServices.push({
                service: parsed.service,
                patterns: parsed.patterns,
              });
            }
          } catch {
            // ignore
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ heartbeatIntervalMs: 30_000 }));
        });
        return;
      }
      if (req.method === 'DELETE' && req.url?.startsWith('/v1/instances/')) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolveListen) =>
      registryServer!.listen(registryPort, '127.0.0.1', resolveListen),
    );
    const registryUrl = `http://127.0.0.1:${registryPort}`;

    const notificationPort = await freePort();
    process.env.SERVICE_NAME = 'w-notification';
    process.env.PORT = String(notificationPort);
    process.env.SERVICE_ADVERTISE_HOST = '127.0.0.1';
    process.env.HEALTH_PORT = String(await freePort());
    process.env.REGISTRY_URL = registryUrl;
    process.env.MONGODB_URI = mongoUri;
    process.env.RABBITMQ_URI = rabbitUri;
    process.env.RABBITMQ_QUEUE = queue;
    process.env.RABBITMQ_EXCHANGE = exchange;
    process.env.RABBITMQ_DLX = dlx;
    process.env.RABBITMQ_DLQ = dlq;
    process.env.RABBITMQ_RETRY_DELAYS_MS = '200,400';
    process.env.NOTIFICATION_COLLECTION = collectionName;
    process.env.NOTIFICATION_LOCALES = 'vi,en';
    process.env.NOTIFICATION_TEMPLATES_PATH = templatesPath;
    process.env.NOTIFICATION_RULES_PATH = rulesPath;
    process.env.AUTHORIZATION_SERVICE = 'stub-authz';
    process.env.PERMISSION_LIST_PATTERN = 'authorization.users.listByPermission';
    process.env.CENTRIFUGO_API_URL = `${centrifugoHttpBase}/api`;
    process.env.CENTRIFUGO_API_KEY = centrifugoApiKey;
    process.env.CENTRIFUGO_CHANNEL_PREFIX = '#';

    notificationApp = await NestFactory.create(AppModule.forRoot(), {
      logger: false,
      abortOnError: false,
    });
    notificationApp.connectMicroservice<MicroserviceOptions>({
      transport: Transport.TCP,
      options: { host: '127.0.0.1', port: notificationPort },
    });
    await notificationApp.init();
    await startRabbitMQ(notificationApp);
    await notificationApp.startAllMicroservices();

    await until(() =>
      registeredServices.find((s) => s.service === 'w-notification'),
    );

    rabbitService = notificationApp.get(RabbitMQService);
    dbConn = notificationApp.get<Connection>(getDatabaseConnectionToken());
    notificationsCol = dbConn.db!.collection(collectionName);
    await createTestIndexes(
      dbConn,
      NOTIFICATION_TEST_INDEXES.map((spec) => ({
        ...spec,
        collection: collectionName,
      })),
    );
    inboxCol = dbConn.db!.collection(INBOX_COLLECTION);

    await amqpChannel.bindQueue(queue, exchange, 'task.due_soon');
  }, 150_000);

  afterAll(async () => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) {
        delete process.env[key];
      }
    }
    Object.assign(process.env, savedEnv);

    try {
      for (const client of openClients) {
        await client.close().catch(() => undefined);
      }
      await notificationApp?.close();
      if (registryServer) {
        await new Promise<void>((resolveClose) =>
          registryServer!.close(() => resolveClose()),
        );
      }
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await amqpChannel?.close().catch(() => undefined);
            await amqpConn?.close().catch(() => undefined);
          })(),
          new Promise<void>((resolveTimeout) => {
            closeTimer = setTimeout(resolveTimeout, 2000);
          }),
        ]);
      } finally {
        clearTimeout(closeTimer);
      }
    } finally {
      try {
        await infra?.cleanup();
      } finally {
        await auth?.close();
      }
      if (tempDir) {
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  }, 60_000);

  beforeEach(async () => {
    await Promise.all([
      notificationsCol.deleteMany({}),
      inboxCol.deleteMany({}),
    ]);
    while (true) {
      const msg = await amqpChannel!.get(dlq, { noAck: true });
      if (!msg) break;
    }
  });

  it('notifies assignee and PM with localized vi/en content, links to task, pushes realtime, and is idempotent on redelivery', async () => {
    const assigneeId = `u-dev-${randomUUID().slice(0, 6)}`;
    const managerId = `u-pm-${randomUUID().slice(0, 6)}`;
    const taskId = `task-${randomUUID().slice(0, 6)}`;

    const clientAssignee = await openSubscribedClient(assigneeId);
    const clientManager = await openSubscribedClient(managerId);

    const eventId = randomUUID();
    const evt = makeDueSoonEvent(eventId, {
      taskId,
      dueDate: '2026-12-15',
      daysLeft: 2,
      assigneeId,
      managerId,
    });

    await rabbitService.publishEvent(evt, { exchange });

    await until(
      async () =>
        (await notificationsCol.countDocuments({ sourceEventId: eventId })) ===
        2,
    );

    const expectedVi = {
      title: 'Task sắp đến hạn',
      body: 'PRJ-12 “Hoàn thiện API” còn 2 ngày đến hạn (15/12)',
    };
    const expectedEn = {
      title: 'Task due soon',
      body: 'PRJ-12 “Hoàn thiện API” is due in 2 days (Dec 15)',
    };

    const docs = await notificationsCol
      .find({ sourceEventId: eventId })
      .toArray();
    expect(docs.map((d) => d.userId).sort()).toEqual(
      [assigneeId, managerId].sort(),
    );
    for (const doc of docs) {
      expect(doc).toMatchObject({
        template: 'task.due_soon',
        title: expectedVi.title,
        body: expectedVi.body,
        content: { vi: expectedVi, en: expectedEn },
        link: { type: 'task', id: taskId },
        readAt: null,
      });
    }

    const [pubAssignee, pubManager] = await Promise.all([
      clientAssignee.waitForPublication(
        (p) =>
          p.data.kind === 'created' && p.data.notification.sourceEventId === eventId,
      ),
      clientManager.waitForPublication(
        (p) =>
          p.data.kind === 'created' && p.data.notification.sourceEventId === eventId,
      ),
    ]);

    expect(pubAssignee.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: assigneeId,
        template: 'task.due_soon',
        content: { vi: expectedVi, en: expectedEn },
        link: { type: 'task', id: taskId },
      },
    });
    expect(pubManager.data).toMatchObject({
      kind: 'created',
      notification: {
        userId: managerId,
        template: 'task.due_soon',
        content: { vi: expectedVi, en: expectedEn },
        link: { type: 'task', id: taskId },
      },
    });

    // Redelivery with same event id -> idempotent (no new DB rows, no duplicate realtime push, 0 DLQ)
    await rabbitService.publishEvent(evt, { exchange });
    await delay(300);
    expect(
      await notificationsCol.countDocuments({ sourceEventId: eventId }),
    ).toBe(2);
    await Promise.all([
      clientAssignee.assertNoPublication(
        (p) =>
          p.data.kind === 'created' && p.data.notification.sourceEventId === eventId,
        300,
      ),
      clientManager.assertNoPublication(
        (p) =>
          p.data.kind === 'created' && p.data.notification.sourceEventId === eventId,
        300,
      ),
    ]);
    expect(await amqpChannel!.get(dlq, { noAck: true })).toBe(false);
  }, 60_000);

  it('notifies only PM when task is unassigned (assigneeId is null) and uses singular day in en', async () => {
    const unassignedUserId = `u-other-${randomUUID().slice(0, 6)}`;
    const managerId = `u-pm-${randomUUID().slice(0, 6)}`;
    const taskId = `task-${randomUUID().slice(0, 6)}`;

    const clientOther = await openSubscribedClient(unassignedUserId);
    const clientManager = await openSubscribedClient(managerId);

    const eventId = randomUUID();
    await rabbitService.publishEvent(
      makeDueSoonEvent(eventId, {
        taskId,
        dueDate: '2026-12-15',
        daysLeft: 1,
        assigneeId: null,
        managerId,
      }),
      { exchange },
    );

    const stored = await until(() =>
      notificationsCol.findOne({ sourceEventId: eventId, userId: managerId }),
    );
    expect(stored).toMatchObject({
      content: {
        vi: {
          title: 'Task sắp đến hạn',
          body: 'PRJ-12 “Hoàn thiện API” còn 1 ngày đến hạn (15/12)',
        },
        en: {
          title: 'Task due soon',
          body: 'PRJ-12 “Hoàn thiện API” is due in 1 day (Dec 15)',
        },
      },
      link: { type: 'task', id: taskId },
    });
    expect(
      await notificationsCol.countDocuments({ sourceEventId: eventId }),
    ).toBe(1);

    await clientManager.waitForPublication(
      (p) =>
        p.data.kind === 'created' && p.data.notification.sourceEventId === eventId,
    );
    await clientOther.assertNoPublication(() => true, 300);
  }, 60_000);

  it('deduplicates when assigneeId equals managerId and handles zero recipients when both are null', async () => {
    const pmId = `u-pm-same-${randomUUID().slice(0, 6)}`;
    const taskId = `task-${randomUUID().slice(0, 6)}`;
    const clientPm = await openSubscribedClient(pmId);

    const samePersonEventId = randomUUID();
    await rabbitService.publishEvent(
      makeDueSoonEvent(samePersonEventId, {
        taskId,
        dueDate: '2026-01-05',
        daysLeft: 3,
        assigneeId: pmId,
        managerId: pmId,
      }),
      { exchange },
    );

    const stored = await until(() =>
      notificationsCol.findOne({
        sourceEventId: samePersonEventId,
        userId: pmId,
      }),
    );
    expect(stored).toMatchObject({
      content: {
        vi: {
          title: 'Task sắp đến hạn',
          body: 'PRJ-12 “Hoàn thiện API” còn 3 ngày đến hạn (05/01)',
        },
        en: {
          title: 'Task due soon',
          body: 'PRJ-12 “Hoàn thiện API” is due in 3 days (Jan 5)',
        },
      },
    });
    expect(
      await notificationsCol.countDocuments({
        sourceEventId: samePersonEventId,
      }),
    ).toBe(1);

    await clientPm.waitForPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === samePersonEventId,
    );
    await clientPm.assertNoPublication(
      (p) =>
        p.data.kind === 'created' &&
        p.data.notification.sourceEventId === samePersonEventId,
      300,
    );

    const emptyEventId = randomUUID();
    await rabbitService.publishEvent(
      makeDueSoonEvent(emptyEventId, {
        assigneeId: null,
        managerId: null,
      }),
      { exchange },
    );
    await until(() =>
      inboxCol.findOne({ _id: `w-notification:${emptyEventId}` as any }),
    );
    expect(
      await notificationsCol.countDocuments({ sourceEventId: emptyEventId }),
    ).toBe(0);
    expect(await amqpChannel!.get(dlq, { noAck: true })).toBe(false);
  }, 60_000);
});
