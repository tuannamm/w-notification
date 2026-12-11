import 'reflect-metadata';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  type Server as HttpServer,
} from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller, Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import {
  ClientProxyFactory,
  MessagePattern,
  Payload,
  Transport,
  type ClientProxy,
  type MicroserviceOptions,
} from '@nestjs/microservices';
import * as amqp from 'amqplib';
import type { Collection, Connection } from 'mongoose';
import { firstValueFrom } from 'rxjs';
import { getDatabaseConnectionToken } from '@lib-infrastructure/database';
import {
  acquireTestInfra,
  type TestInfraScope,
} from '@lib-infrastructure/jest-preset/test-infra';
import {
  startFakeJwks,
  type FakeJwks,
} from '@lib-infrastructure/keycloak/testing';
import { INBOX_COLLECTION } from '@lib-infrastructure/events';
import type { Page } from '@lib-infrastructure/pagination';
import {
  RabbitMQService,
  startRabbitMQ,
  type RmqEvent,
} from '@lib-infrastructure/rabbitmq';
import { AppModule } from '../src/app.module';
import { NOTIFICATION_REALTIME_PUBLISHER } from '../src/bootstrap/tokens';
import type {
  NotificationRealtimeEvent,
  NotificationView,
} from '../src/domain/models/notification';
import type { CentrifugoRealtimePublisher } from '../src/infrastructure/realtime/centrifugo.publisher';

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
    Promise<T | false | null | undefined> | T | false | null | undefined,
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

function gatewayPayload(
  userId: string,
  fields: Record<string, unknown> = {},
  requestId = `req-${randomUUID()}`,
): Record<string, unknown> {
  return {
    ...fields,
    requestId,
    user: {
      sub: userId,
      iss: 'http://n2-idp.local/realms/test',
    },
  };
}

interface CentrifugoReply {
  id?: number;
  connect?: Record<string, unknown>;
  subscribe?: {
    recovered?: boolean;
    epoch?: string;
    offset?: number;
    publications?: Array<{ data: NotificationRealtimeEvent; offset?: number }>;
  };
  error?: { code: number; message: string };
  push?: {
    channel?: string;
    pub?: { data: NotificationRealtimeEvent; offset?: number };
  };
}

class CentrifugoTestClient {
  private readonly ws: WebSocket;
  private readonly openPromise: Promise<void>;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (r: CentrifugoReply) => void; reject: (e: Error) => void }
  >();
  private readonly publications: Array<{
    channel: string;
    data: NotificationRealtimeEvent;
    offset?: number;
  }> = [];
  private readonly pubWaiters: Array<
    (pub: {
      channel: string;
      data: NotificationRealtimeEvent;
      offset?: number;
    }) => void
  > = [];

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.openPromise = new Promise((resolve, reject) => {
      this.ws.addEventListener('open', () => resolve(), { once: true });
      this.ws.addEventListener(
        'error',
        () => reject(new Error('WebSocket connection error')),
        { once: true },
      );
    });
    this.ws.addEventListener('message', (event) => {
      const text = String(event.data);
      for (const line of text.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const frame = JSON.parse(trimmed) as CentrifugoReply;
        if (Object.keys(frame).length === 0) {
          // Ping frame -> send pong
          if (this.ws.readyState === WebSocket.OPEN) {
            this.ws.send('{}');
          }
          continue;
        }
        if (typeof frame.id === 'number') {
          const waiter = this.pending.get(frame.id);
          if (waiter) {
            this.pending.delete(frame.id);
            waiter.resolve(frame);
          }
          continue;
        }
        if (frame.push?.pub && frame.push.channel) {
          const item = {
            channel: frame.push.channel,
            data: frame.push.pub.data,
            offset: frame.push.pub.offset,
          };
          const waiter = this.pubWaiters.shift();
          if (waiter) {
            waiter(item);
          } else {
            this.publications.push(item);
          }
        }
      }
    });
  }

  private async sendCommand(
    payload: Record<string, unknown>,
  ): Promise<CentrifugoReply> {
    await this.openPromise;
    const id = this.nextId++;
    return new Promise<CentrifugoReply>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Centrifugo command ${id} timed out`));
      }, 10_000);
      this.pending.set(id, {
        resolve: (reply) => {
          clearTimeout(timer);
          resolve(reply);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      this.ws.send(JSON.stringify({ id, ...payload }));
    });
  }

  async connect(token: string): Promise<CentrifugoReply> {
    const reply = await this.sendCommand({ connect: { token } });
    if (reply.error) {
      throw new Error(
        `Connect failed (${reply.error.code}): ${reply.error.message}`,
      );
    }
    return reply;
  }

  async subscribe(
    channel: string,
    opts: { recover?: boolean; offset?: number; epoch?: string } = {},
  ): Promise<CentrifugoReply> {
    return this.sendCommand({ subscribe: { channel, ...opts } });
  }

  async nextPublication(timeoutMs = 10_000): Promise<{
    channel: string;
    data: NotificationRealtimeEvent;
    offset?: number;
  }> {
    const queued = this.publications.shift();
    if (queued) return queued;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.pubWaiters.indexOf(onPub);
        if (idx >= 0) this.pubWaiters.splice(idx, 1);
        reject(new Error('Timed out waiting for Centrifugo publication'));
      }, timeoutMs);
      const onPub = (item: {
        channel: string;
        data: NotificationRealtimeEvent;
        offset?: number;
      }) => {
        clearTimeout(timer);
        resolve(item);
      };
      this.pubWaiters.push(onPub);
    });
  }

  async close(): Promise<void> {
    if (
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000);
      this.ws.addEventListener(
        'close',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
      this.ws.close();
    });
  }
}

describe('w-notification integration (real Mongo rs0 + RabbitMQ + Redis + Centrifugo)', () => {
  const savedEnv = { ...process.env };
  const suffix = randomUUID().slice(0, 8);
  const prefix = process.env.TEST_CONTAINER_PREFIX?.trim() || 'n6fa';
  const tag = `${prefix}-${suffix}`;
  const exchange = `events.${tag}`;
  const queue = `w-notification.${tag}`;
  const dlx = `${queue}.dlx`;
  const dlq = `${queue}.dlq`;
  const collectionName = `notifications_${tag}`;
  const audience = 'test-client';
  let auth: FakeJwks | undefined;
  let infra: TestInfraScope | undefined;
  let channelPrefix = '';

  let permissionPages: Array<{
    userIds: string[];
    nextCursor: string | null;
    includesUnassignedDefaultMembers?: true;
  }> = [];
  let permissionCalls = 0;

  let tempDir: string | undefined;
  let centrifugoWsUrl = '';
  let amqpConn: amqp.ChannelModel | undefined;
  let amqpChannel: amqp.Channel | undefined;
  let registryServer: HttpServer | undefined;
  let authzApp: INestApplication | undefined;
  let notificationApp: INestApplication | undefined;
  let rpcClient: ClientProxy | undefined;
  let rabbitService: RabbitMQService;
  let dbConn: Connection;
  let realtimePublisher: CentrifugoRealtimePublisher;
  let notificationsCol: Collection;
  let inboxCol: Collection;
  const openClients: CentrifugoTestClient[] = [];
  const registeredServices: Array<{ service: string; patterns: string[] }> = [];

  const rpc = <T>(pattern: string, payload: Record<string, unknown>) =>
    firstValueFrom(rpcClient!.send<T>(pattern, payload));

  const drainQueue = async (q: string): Promise<unknown[]> => {
    const items: unknown[] = [];
    while (true) {
      const msg = await amqpChannel!.get(q, { noAck: true });
      if (!msg) break;
      items.push(JSON.parse(msg.content.toString('utf8')));
    }
    return items;
  };

  async function openClientFor(userId: string): Promise<CentrifugoTestClient> {
    const client = new CentrifugoTestClient(centrifugoWsUrl);
    openClients.push(client);
    await client.connect(auth!.signToken({ sub: userId }));
    return client;
  }

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), `${tag}-cfg-`));
    const templatesPath = join(tempDir, 'templates.json');
    const rulesPath = join(tempDir, 'rules.json');

    writeFileSync(
      templatesPath,
      JSON.stringify({
        aa: {
          'item.assigned': {
            title: 'Item assigned',
            body: 'Assigned {{itemTitle}} in {{groupName}}',
            select: {
              groupName: {
                field: 'data.groupCode',
                values: { INTERNAL: 'Core' },
              },
            },
          },
          'request.pending': {
            title: 'Review needed',
            body: 'Pending review: {{subjectLabel}}',
          },
        },
        bb: {
          'item.assigned': {
            title: 'Assigned elsewhere',
            body: 'Second {{itemTitle}} in {{groupName}}',
            select: {
              groupName: {
                field: 'data.groupCode',
                values: { INTERNAL: 'Translated group' },
              },
            },
          },
          'request.pending': {
            title: 'Second review',
            body: 'Second {{subjectLabel}}',
          },
        },
      }),
    );

    writeFileSync(
      rulesPath,
      JSON.stringify([
        {
          event: 'item.assigned',
          version: 1,
          when: [{ field: 'data.silent', notEquals: true }],
          recipients: [{ fromField: 'data.assigneeId' }],
          excludeActor: true,
          template: 'item.assigned',
          params: {
            itemTitle: 'data.itemTitle',
            groupName: 'data.groupName',
          },
          link: { type: 'item', id: 'data.itemId' },
        },
        {
          event: 'request.created',
          version: 1,
          recipients: [
            { fromField: 'data.reviewers' },
            {
              permission: 'requests:review',
              when: [{ field: 'data.reviewers', isEmpty: true }],
            },
          ],
          excludeActor: true,
          template: 'request.pending',
          params: {
            subjectLabel: 'data.subject.label',
          },
          link: { type: 'request', id: 'data.requestId' },
        },
      ]),
    );

    // The helper shares Mongo/RabbitMQ and owns an isolated JWKS-configured Centrifugo/Redis pair.
    auth = await startFakeJwks({ host: '0.0.0.0', audience });
    const dockerJwks = new URL(auth.jwksUrl);
    dockerJwks.hostname = 'host.docker.internal';
    infra = await acquireTestInfra({
      project: 'w-notification',
      suite: 'notification-integration',
      services: ['mongo', 'rabbitmq', 'centrifugo'],
      centrifugo: {
        jwksUrl: dockerJwks.toString(),
        issuer: auth.issuer,
        audience,
      },
    });
    // Custom JWKS owns a private Centrifugo/Redis pair; no channel is shared across suites.
    channelPrefix = '#';
    const mongoUri = infra.mongo!.uri;
    const rabbitUri = infra.rabbitmq!.uri;
    const centrifugoHttpBase = infra.centrifugo!.httpUrl;
    const centrifugoApiKey = infra.centrifugo!.apiKey;
    centrifugoWsUrl = infra.centrifugo!.wsUrl;
    amqpConn = await amqp.connect(rabbitUri);
    amqpConn.on('error', () => undefined);
    amqpChannel = await amqpConn.createChannel();
    amqpChannel.on('error', () => undefined);

    // 5. Stub permission RPC server + HTTP service discovery server
    @Controller()
    class StubAuthzController {
      @MessagePattern('authz.users.listByPermission')
      listByPermission(
        @Payload() input: { permission: string; cursor?: string },
      ) {
        permissionCalls++;
        if (input.cursor === undefined) {
          return (
            permissionPages[0] ?? {
              userIds: [],
              nextCursor: null,
            }
          );
        }
        const pageIndex = Number(input.cursor.replace('page-', ''));
        return (
          permissionPages[pageIndex] ?? {
            userIds: [],
            nextCursor: null,
          }
        );
      }
    }

    @Module({ controllers: [StubAuthzController] })
    class StubAuthzModule {}

    authzApp = await NestFactory.create(StubAuthzModule, {
      logger: false,
      abortOnError: false,
    });
    const authzTcp = authzApp.connectMicroservice<MicroserviceOptions>({
      transport: Transport.TCP,
      options: { host: '127.0.0.1', port: 0 },
    });
    await authzApp.init();
    await authzApp.startAllMicroservices();
    const authzPort = (authzTcp.unwrap() as any).address().port as number;

    const registryPort = await freePort();
    registryServer = createHttpServer((req, res) => {
      if (req.method === 'GET' && req.url === '/v1/snapshot') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            instances: [
              {
                id: 'stub-authz-1',
                service: 'stub-authz',
                host: '127.0.0.1',
                port: authzPort,
                patterns: ['authz.users.listByPermission'],
              },
            ],
          }),
        );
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
    await new Promise<void>((resolve) =>
      registryServer!.listen(registryPort, '127.0.0.1', resolve),
    );
    const registryUrl = `http://127.0.0.1:${registryPort}`;

    // 6. Boot real w-notification AppModule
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
    process.env.NOTIFICATION_LOCALES = 'aa,bb';
    process.env.NOTIFICATION_TEMPLATES_PATH = templatesPath;
    process.env.NOTIFICATION_RULES_PATH = rulesPath;
    process.env.AUTHORIZATION_SERVICE = 'stub-authz';
    process.env.PERMISSION_LIST_PATTERN = 'authz.users.listByPermission';
    process.env.CENTRIFUGO_API_URL = `${centrifugoHttpBase}/api`;
    process.env.CENTRIFUGO_API_KEY = centrifugoApiKey;
    process.env.CENTRIFUGO_CHANNEL_PREFIX = channelPrefix;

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

    rpcClient = ClientProxyFactory.create({
      transport: Transport.TCP,
      options: { host: '127.0.0.1', port: notificationPort },
    });

    rabbitService = notificationApp.get(RabbitMQService);
    realtimePublisher = notificationApp.get(NOTIFICATION_REALTIME_PUBLISHER);
    dbConn = notificationApp.get<Connection>(getDatabaseConnectionToken());
    notificationsCol = dbConn.db!.collection(collectionName);
    inboxCol = dbConn.db!.collection(INBOX_COLLECTION);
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
      rpcClient?.close();
      await notificationApp?.close();
      await authzApp?.close();
      if (registryServer) {
        await new Promise<void>((resolve) =>
          registryServer!.close(() => resolve()),
        );
      }
      let closeTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          (async () => {
            await amqpChannel?.close().catch(() => undefined);
            await amqpConn?.close().catch(() => undefined);
          })(),
          new Promise<void>((resolve) => {
            closeTimer = setTimeout(resolve, 2000);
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
    permissionPages = [];
    permissionCalls = 0;
    await Promise.all([
      notificationsCol.deleteMany({}),
      inboxCol.deleteMany({}),
    ]);
    await drainQueue(dlq);
  });

  it('creates required indexes, registers 6 RPC patterns, and does not auto-bind event routing keys', async () => {
    const indexes = await notificationsCol.indexes();
    const indexKeys = indexes.map((i) => i.key);
    expect(indexKeys).toEqual(
      expect.arrayContaining([
        { userId: 1, createdAt: -1, _id: -1 },
        { userId: 1, readAt: 1, createdAt: -1, _id: -1 },
        { sourceEventId: 1, userId: 1 },
      ]),
    );
    const uniqueIdx = indexes.find(
      (i) => i.name === 'notification_source_event_user_unique',
    );
    expect(uniqueIdx?.unique).toBe(true);

    const reg = registeredServices.find((s) => s.service === 'w-notification')!;
    expect(reg.patterns).toEqual(
      expect.arrayContaining([
        'notification.list',
        'notification.unreadCount',
        'notification.markRead',
        'notification.markAllRead',
        'notification.delete',
        'notification.deleteAll',
      ]),
    );

    // Unbound routing key fails mandatory publish -> proves zero auto-bindings
    await expect(
      rabbitService.publishEvent(
        {
          id: randomUUID(),
          type: 'item',
          action: 'assigned',
          version: 1,
          source: 'svc-test',
          occurredAt: new Date().toISOString(),
          correlationId: 'corr-unbound',
          actor: { type: 'user', id: 'u-1' },
          data: {
            itemId: 'i-1',
            itemTitle: 'T',
            groupName: 'G',
            assigneeId: 'u-2',
          },
        },
        { exchange },
      ),
    ).rejects.toThrow(/matching queue/);

    // Bind routing keys explicitly in test setup only
    await amqpChannel!.bindQueue(queue, exchange, 'item.assigned');
    await amqpChannel!.bindQueue(queue, exchange, 'request.created');
    await amqpChannel!.bindQueue(queue, exchange, 'unmatched.event');
  });

  it('consumes bound event, stores once, pushes to Centrifugo personal channel, enforces channel isolation, and deduplicates redelivery', async () => {
    const userA = `u-a-${randomUUID().slice(0, 6)}`;
    const userB = `u-b-${randomUUID().slice(0, 6)}`;

    const clientA = await openClientFor(userA);
    const subA = await clientA.subscribe(`${channelPrefix}${userA}`);
    expect(subA.error).toBeUndefined();

    // User B must NOT be allowed to subscribe to User A's personal channel
    const clientB = await openClientFor(userB);
    const subCross = await clientB.subscribe(`${channelPrefix}${userA}`);
    expect(subCross.error?.code).toBe(103);

    const eventId = randomUUID();
    const evt: RmqEvent = {
      id: eventId,
      type: 'item',
      action: 'assigned',
      version: 1,
      source: 'svc-source',
      occurredAt: new Date().toISOString(),
      correlationId: `corr-${eventId}`,
      actor: { type: 'user', id: userB },
      data: {
        itemId: 'item-42',
        itemTitle: 'Ship realtime',
        groupName: 'Core',
        groupCode: 'INTERNAL',
        assigneeId: userA,
      },
    };

    await rabbitService.publishEvent(evt, { exchange });

    const stored = await until(() =>
      notificationsCol.findOne({ sourceEventId: eventId, userId: userA }),
    );
    expect(stored).toMatchObject({
      userId: userA,
      template: 'item.assigned',
      title: 'Item assigned',
      body: 'Assigned Ship realtime in Core',
      content: {
        aa: { title: 'Item assigned', body: 'Assigned Ship realtime in Core' },
        bb: {
          title: 'Assigned elsewhere',
          body: 'Second Ship realtime in Translated group',
        },
      },
      link: { type: 'item', id: 'item-42' },
      source: 'svc-source',
      sourceEventId: eventId,
      readAt: null,
    });

    const inboxRow = await inboxCol.findOne({
      _id: `w-notification:${eventId}` as any,
    });
    expect(inboxRow).toBeTruthy();

    const pub = await clientA.nextPublication();
    expect(pub.channel).toBe(`${channelPrefix}${userA}`);
    expect(pub.data).toMatchObject({
      kind: 'created',
      notification: {
        id: stored._id,
        userId: userA,
        title: 'Item assigned',
        body: 'Assigned Ship realtime in Core',
        content: {
          aa: {
            title: 'Item assigned',
            body: 'Assigned Ship realtime in Core',
          },
          bb: {
            title: 'Assigned elsewhere',
            body: 'Second Ship realtime in Translated group',
          },
        },
      },
    });

    // Duplicate redelivery of the exact same event id -> stored once, 0 DLQ
    await rabbitService.publishEvent(evt, { exchange });
    await delay(300);
    expect(
      await notificationsCol.countDocuments({ sourceEventId: eventId }),
    ).toBe(1);
    expect(await amqpChannel!.get(dlq, { noAck: true })).toBe(false);
  });

  it('acks events without matching rule or failing when, and sends missing referenced fields to DLQ', async () => {
    const unmatchedId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: unmatchedId,
        type: 'unmatched',
        action: 'event',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-unmatched',
        actor: { type: 'user', id: 'u-1' },
        data: { foo: 'bar' },
      },
      { exchange },
    );

    const silentId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: silentId,
        type: 'item',
        action: 'assigned',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-silent',
        actor: { type: 'user', id: 'u-1' },
        data: {
          silent: true,
          itemId: 'i-1',
          itemTitle: 'T',
          groupName: 'G',
          assigneeId: 'u-2',
        },
      },
      { exchange },
    );

    await until(() =>
      inboxCol.findOne({ _id: `w-notification:${unmatchedId}` as any }),
    );
    await until(() =>
      inboxCol.findOne({ _id: `w-notification:${silentId}` as any }),
    );
    expect(await notificationsCol.countDocuments({})).toBe(0);
    expect(await amqpChannel!.get(dlq, { noAck: true })).toBe(false);

    // Matching rule with missing required field -> NonRetryableError -> DLQ immediately
    const badId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: badId,
        type: 'item',
        action: 'assigned',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-bad',
        actor: { type: 'user', id: 'u-1' },
        data: {
          itemId: 'i-bad',
          assigneeId: 'u-2',
          // itemTitle and groupName intentionally omitted
        },
      },
      { exchange },
    );

    const dlqMsg = await until(() => amqpChannel!.get(dlq, { noAck: true }));
    expect(dlqMsg).toBeTruthy();
    expect(
      await notificationsCol.countDocuments({ sourceEventId: badId }),
    ).toBe(0);
    expect(
      await inboxCol.findOne({ _id: `w-notification:${badId}` as any }),
    ).toBeNull();
  });

  it('expands paginated permission recipients, excludes actor, and handles includesUnassignedDefaultMembers', async () => {
    const actorId = `u-actor-${randomUUID().slice(0, 6)}`;
    const rev1 = `u-rev1-${randomUUID().slice(0, 6)}`;
    const rev2 = `u-rev2-${randomUUID().slice(0, 6)}`;
    permissionPages = [
      {
        userIds: [actorId, rev1],
        nextCursor: 'page-1',
        includesUnassignedDefaultMembers: true,
      },
      {
        userIds: [rev2, rev1],
        nextCursor: null,
        includesUnassignedDefaultMembers: true,
      },
    ];

    const eventId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: eventId,
        type: 'request',
        action: 'created',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: `corr-${eventId}`,
        actor: { type: 'user', id: actorId },
        data: {
          requestId: 'req-99',
          subject: { label: 'Weekly report' },
          reviewers: [],
        },
      },
      { exchange },
    );

    await until(
      async () =>
        (await notificationsCol.countDocuments({ sourceEventId: eventId })) ===
        2,
    );

    const docs = await notificationsCol
      .find({ sourceEventId: eventId })
      .toArray();
    expect(docs.map((d) => d.userId).sort()).toEqual([rev1, rev2].sort());
    expect(permissionCalls).toBe(2);
  });

  it('serves all 6 RPCs with strict actor scoping, emits realtime sync events, and supports Centrifugo Redis recovery', async () => {
    const user1 = `u-rpc1-${randomUUID().slice(0, 6)}`;
    const user2 = `u-rpc2-${randomUUID().slice(0, 6)}`;

    const client1 = await openClientFor(user1);
    const sub1 = await client1.subscribe(`${channelPrefix}${user1}`);
    expect(sub1.error).toBeUndefined();

    // Create 3 notifications for user1 and 1 for user2
    for (let i = 1; i <= 3; i++) {
      await rabbitService.publishEvent(
        {
          id: randomUUID(),
          type: 'item',
          action: 'assigned',
          version: 1,
          source: 'svc-source',
          occurredAt: new Date().toISOString(),
          correlationId: `corr-list-${i}`,
          actor: { type: 'user', id: user2 },
          data: {
            itemId: `item-${i}`,
            itemTitle: `Item ${i}`,
            groupName: 'Team',
            assigneeId: user1,
          },
        },
        { exchange },
      );
      await client1.nextPublication();
      await delay(15);
    }

    await rabbitService.publishEvent(
      {
        id: randomUUID(),
        type: 'item',
        action: 'assigned',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-other',
        actor: { type: 'user', id: user1 },
        data: {
          itemId: 'item-other',
          itemTitle: 'Other',
          groupName: 'Team',
          assigneeId: user2,
        },
      },
      { exchange },
    );
    await until(
      async () =>
        (await notificationsCol.countDocuments({ userId: user2 })) === 1,
    );

    // 1. unreadCount
    expect(
      await rpc<{ count: number }>(
        'notification.unreadCount',
        gatewayPayload(user1),
      ),
    ).toEqual({ count: 3 });

    // 2. list with keyset pagination
    const page1 = await rpc<Page<NotificationView>>(
      'notification.list',
      gatewayPayload(user1, { limit: '2' }),
    );
    expect(page1.items).toHaveLength(2);
    expect(page1.pageInfo.hasNext).toBe(true);
    expect(page1.pageInfo.nextCursor).toBeTruthy();

    const page2 = await rpc<Page<NotificationView>>(
      'notification.list',
      gatewayPayload(user1, { limit: '2', cursor: page1.pageInfo.nextCursor }),
    );
    expect(page2.items).toHaveLength(1);
    expect(page2.pageInfo.hasNext).toBe(false);

    const targetId = page1.items[0].id;

    // Cross-user markRead and delete -> 404
    await expect(
      rpc('notification.markRead', gatewayPayload(user2, { id: targetId })),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });
    await expect(
      rpc('notification.delete', gatewayPayload(user2, { id: targetId })),
    ).rejects.toMatchObject({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
    });

    // 3. markRead -> emits 'read'
    const marked = await rpc<NotificationView>(
      'notification.markRead',
      gatewayPayload(user1, { id: targetId }),
    );
    expect(marked.readAt).toBeTruthy();
    const readPub = await client1.nextPublication();
    expect(readPub.data).toEqual({
      kind: 'read',
      id: targetId,
      readAt: marked.readAt,
    });

    // unread=true filter returns 2, unread=false returns 1
    const unreadPage = await rpc<Page<NotificationView>>(
      'notification.list',
      gatewayPayload(user1, { unread: 'true' }),
    );
    expect(unreadPage.items).toHaveLength(2);
    const readPage = await rpc<Page<NotificationView>>(
      'notification.list',
      gatewayPayload(user1, { unread: 'false' }),
    );
    expect(readPage.items).toHaveLength(1);
    expect(readPage.items[0].id).toBe(targetId);

    // 4. markAllRead -> emits 'read_all'
    const markAllRes = await rpc<{ updatedCount: number; readAt: string }>(
      'notification.markAllRead',
      gatewayPayload(user1),
    );
    expect(markAllRes.updatedCount).toBe(2);
    const readAllPub = await client1.nextPublication();
    expect(readAllPub.data).toEqual({
      kind: 'read_all',
      readAt: markAllRes.readAt,
      updatedCount: 2,
    });
    expect(
      await rpc<{ count: number }>(
        'notification.unreadCount',
        gatewayPayload(user1),
      ),
    ).toEqual({ count: 0 });

    // 5. delete single -> emits 'deleted'
    await rpc('notification.delete', gatewayPayload(user1, { id: targetId }));
    const deletedPub = await client1.nextPublication();
    expect(deletedPub.data).toEqual({ kind: 'deleted', id: targetId });

    // 6. deleteAll -> emits 'deleted_all', leaves user2 untouched
    const deleteAllRes = await rpc<{ deletedCount: number }>(
      'notification.deleteAll',
      gatewayPayload(user1),
    );
    expect(deleteAllRes.deletedCount).toBe(2);
    const deleteAllPub = await client1.nextPublication();
    expect(deleteAllPub.data).toEqual({
      kind: 'deleted_all',
      deletedCount: 2,
    });
    expect(
      await rpc<{ count: number }>(
        'notification.unreadCount',
        gatewayPayload(user2),
      ),
    ).toEqual({ count: 1 });

    // 7. Centrifugo Redis history recovery after disconnect
    const lastOffset = deleteAllPub.offset!;
    const epoch = sub1.subscribe!.epoch!;
    expect(lastOffset).toBeGreaterThan(0);
    expect(epoch).toBeTruthy();

    await client1.close();

    const missedEventId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: missedEventId,
        type: 'item',
        action: 'assigned',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: 'corr-missed',
        actor: { type: 'user', id: user2 },
        data: {
          itemId: 'item-missed',
          itemTitle: 'Missed while offline',
          groupName: 'Team',
          assigneeId: user1,
        },
      },
      { exchange },
    );

    await until(() =>
      notificationsCol.findOne({ sourceEventId: missedEventId, userId: user1 }),
    );
    await delay(150);

    const recoveredClient = await openClientFor(user1);
    const recSub = await recoveredClient.subscribe(`${channelPrefix}${user1}`, {
      recover: true,
      offset: lastOffset,
      epoch,
    });
    expect(recSub.error).toBeUndefined();
    expect(recSub.subscribe?.recovered).toBe(true);
    expect(recSub.subscribe?.publications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          data: expect.objectContaining({
            kind: 'created',
            notification: expect.objectContaining({
              sourceEventId: missedEventId,
              body: 'Assigned Missed while offline in Team',
            }),
          }),
        }),
      ]),
    );
  }, 60_000);

  it('blocks channel-injection userIds (userA,userB) across event DLQ, permission RPC skip, and direct Centrifugo publisher', async () => {
    const userA = `u-inj-a-${randomUUID().slice(0, 6)}`;
    const userB = `u-inj-b-${randomUUID().slice(0, 6)}`;
    const injectedRecipient = `${userA},${userB}`;

    // 1. Prove real Centrifugo would allow userB to read #<userA>,<userB> if we ever published to it.
    const clientA = await openClientFor(userA);
    const subA = await clientA.subscribe(`${channelPrefix}${userA}`);
    expect(subA.error).toBeUndefined();

    const clientB = await openClientFor(userB);
    const subInjected = await clientB.subscribe(
      `${channelPrefix}${injectedRecipient}`,
    );
    expect(subInjected.error).toBeUndefined();

    // 2. Event fromField with "userA,userB" and actor=userB -> NonRetryableError (DLQ), 0 DB rows, 0 Centrifugo messages.
    const injectedEventId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: injectedEventId,
        type: 'item',
        action: 'assigned',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: `corr-${injectedEventId}`,
        actor: { type: 'user', id: userB },
        data: {
          itemId: 'item-inj-1',
          itemTitle: 'Secret item',
          groupName: 'Core',
          assigneeId: injectedRecipient,
        },
      },
      { exchange },
    );

    const dlqMsg = await until(() => amqpChannel!.get(dlq, { noAck: true }));
    expect(dlqMsg).toBeTruthy();
    expect(
      await notificationsCol.countDocuments({ sourceEventId: injectedEventId }),
    ).toBe(0);

    // 3. Permission RPC returning ["userA,userB", userA] -> invalid id skipped, valid userA still delivered.
    permissionPages = [
      {
        userIds: [injectedRecipient, userA],
        nextCursor: null,
      },
    ];
    const permEventId = randomUUID();
    await rabbitService.publishEvent(
      {
        id: permEventId,
        type: 'request',
        action: 'created',
        version: 1,
        source: 'svc-source',
        occurredAt: new Date().toISOString(),
        correlationId: `corr-${permEventId}`,
        actor: { type: 'user', id: userB },
        data: {
          requestId: 'req-inj-1',
          subject: { label: 'Perm check' },
          reviewers: [],
        },
      },
      { exchange },
    );

    const validStored = await until(() =>
      notificationsCol.findOne({ sourceEventId: permEventId, userId: userA }),
    );
    expect(validStored).toBeTruthy();
    expect(
      await notificationsCol.countDocuments({ sourceEventId: permEventId }),
    ).toBe(1);

    const pubA = await clientA.nextPublication();
    expect(pubA.data).toMatchObject({
      kind: 'created',
      notification: { sourceEventId: permEventId, userId: userA },
    });

    // 4. Direct publisher call with injected id must skip before hitting Centrifugo.
    await realtimePublisher.publishToUser(injectedRecipient, {
      kind: 'deleted',
      id: 'never-sent',
    });

    await expect(clientB.nextPublication(500)).rejects.toThrow(/Timed out/);
  }, 60_000);
});
