import type { ConsumedEnvelope } from '@lib-infrastructure/events';
import { NonRetryableError } from '@lib-infrastructure/rabbitmq';
import type { Notification } from '../../domain/models/notification';
import { parseRules } from '../../domain/rules/rule-engine';
import { parseTemplates } from '../../domain/templates/template-engine';
import {
  MaxRecipientsExceededError,
  PermissionExpansionTimeoutError,
} from '../../infrastructure/rpc/permission-recipients.client';
import type {
  NotificationRealtimePublisherPort,
  NotificationRepositoryPort,
} from '../ports/notification.ports';
import { RecipientExpander } from '../services/recipient-expander';
import {
  ProcessNotificationEventCommand,
  ProcessNotificationEventHandler,
} from './process-notification-event.command';

describe('ProcessNotificationEventHandler', () => {
  const templates = parseTemplates({
    'item.assigned': {
      title: 'Assigned',
      body: 'Item {{itemTitle}}',
    },
    'request.pending': {
      title: 'Pending',
      body: 'Request {{label}}',
    },
  });

  const rules = parseRules(
    [
      {
        event: 'item.assigned',
        version: 1,
        recipients: [{ fromField: 'data.assigneeId' }],
        excludeActor: true,
        template: 'item.assigned',
        params: { itemTitle: 'data.itemTitle' },
        link: { type: 'item', id: 'data.itemId' },
      },
      {
        event: 'request.created',
        version: 1,
        when: [{ field: 'data.auto', notEquals: true }],
        recipients: [
          { fromField: 'data.reviewers' },
          {
            permission: 'requests:review',
            when: [{ field: 'data.reviewers', isEmpty: true }],
          },
        ],
        excludeActor: true,
        template: 'request.pending',
        params: { label: 'data.label' },
        link: { type: 'request', id: 'data.requestId' },
      },
    ],
    templates,
  );

  function createHarness(options?: {
    failCommit?: boolean;
    failRealtime?: boolean;
    existingUsers?: string[];
    permissionUsers?: string[];
    permissionError?: Error;
    maxRecipients?: number;
    localized?: boolean;
  }) {
    const inserted: Notification[] = [];
    const published: unknown[] = [];
    let committed = false;

    const repository: jest.Mocked<NotificationRepositoryPort> = {
      findExistingUserIdsBySourceEvent: jest
        .fn()
        .mockResolvedValue(new Set(options?.existingUsers ?? [])),
      insertMany: jest.fn(async (records) => {
        inserted.push(...records);
      }),
      list: jest.fn(),
      countUnread: jest.fn(),
      markRead: jest.fn(),
      markAllRead: jest.fn(),
      deleteById: jest.fn(),
      deleteAll: jest.fn(),
    };

    const realtime: jest.Mocked<NotificationRealtimePublisherPort> = {
      publishToUser: jest.fn(),
      publishBatch: jest.fn(async (items) => {
        if (!committed) {
          throw new Error('Published before commit!');
        }
        if (options?.failRealtime) {
          throw new Error('realtime down');
        }
        published.push(...items);
      }),
    };

    const afterCommitCbs: Array<() => void | Promise<void>> = [];
    const uow = {
      run: jest.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
        const res = await fn();
        if (options?.failCommit) {
          throw new Error('commit failed');
        }
        committed = true;
        for (const cb of afterCommitCbs) {
          await cb();
        }
        return res;
      }),
      afterCommit: jest.fn((cb: () => void | Promise<void>) => {
        afterCommitCbs.push(cb);
      }),
    };

    const config = {
      permissionExpansionTimeoutMs: 20_000,
      maxRecipients: options?.maxRecipients ?? 5_000,
      ...(options?.localized ? { locales: ['aa', 'bb'] } : {}),
    };

    let seq = 0;
    const handler = new ProcessNotificationEventHandler(
      rules,
      options?.localized
        ? new Map([
            ['aa', templates],
            [
              'bb',
              parseTemplates({
                'item.assigned': {
                  title: 'Second',
                  body: 'Second {{itemTitle}}',
                },
              }),
            ],
          ])
        : templates,
      new RecipientExpander(
        {
          listUserIdsByPermission: options?.permissionError
            ? jest.fn().mockRejectedValue(options.permissionError)
            : jest.fn().mockResolvedValue(options?.permissionUsers ?? []),
        },
        config,
      ),
      repository,
      realtime,
      uow as any,
      { now: () => new Date('2026-12-09T10:00:00.000Z') },
      { next: () => `00000000-0000-4000-8000-00000000000${++seq}` },
      config,
    );

    return { handler, repository, realtime, inserted, published, uow };
  }

  function makeEnvelope(
    overrides: Partial<ConsumedEnvelope<Record<string, unknown>>> = {},
  ): ConsumedEnvelope<Record<string, unknown>> {
    return {
      id: 'evt-1',
      type: 'item',
      action: 'assigned',
      version: 1,
      source: 'svc-source',
      occurredAt: '2026-12-09T10:00:00.000Z',
      correlationId: 'corr-1',
      actor: { type: 'user', id: 'u-actor' },
      data: {
        itemId: 'item-1',
        itemTitle: 'Write tests',
        assigneeId: 'u-target',
      },
      ...overrides,
    };
  }

  it('stores notification in uow and publishes realtime only after commit', async () => {
    const { handler, inserted, published } = createHarness();
    const res = await handler.execute(
      new ProcessNotificationEventCommand(makeEnvelope()),
    );

    expect(res).toEqual({ createdCount: 1 });
    expect(inserted).toHaveLength(1);
    expect(inserted[0].snapshot()).toMatchObject({
      userId: 'u-target',
      template: 'item.assigned',
      title: 'Assigned',
      body: 'Item Write tests',
      source: 'svc-source',
      sourceEventId: 'evt-1',
      link: { type: 'item', id: 'item-1' },
      readAt: null,
    });
    expect(published).toHaveLength(1);
    expect(published[0]).toMatchObject({
      userId: 'u-target',
      event: { kind: 'created', notification: { id: inserted[0].id } },
    });
  });

  it('stores and publishes every configured locale, using the first as the legacy fields', async () => {
    const { handler, inserted, published } = createHarness({ localized: true });
    await handler.execute(new ProcessNotificationEventCommand(makeEnvelope()));
    const content = {
      aa: { title: 'Assigned', body: 'Item Write tests' },
      bb: { title: 'Second', body: 'Second Write tests' },
    };
    expect(inserted[0].snapshot()).toMatchObject({
      title: 'Assigned',
      body: 'Item Write tests',
      content,
    });
    expect(published[0]).toMatchObject({
      event: { notification: { content } },
    });
  });

  it('ignores unmatched events, wrong versions, and failed when conditions', async () => {
    const { handler, repository, realtime } = createHarness();

    await expect(
      handler.execute(
        new ProcessNotificationEventCommand(
          makeEnvelope({ type: 'other', action: 'happened' }),
        ),
      ),
    ).resolves.toEqual({ createdCount: 0 });

    await expect(
      handler.execute(
        new ProcessNotificationEventCommand(makeEnvelope({ version: 2 })),
      ),
    ).resolves.toEqual({ createdCount: 0 });

    await expect(
      handler.execute(
        new ProcessNotificationEventCommand(
          makeEnvelope({
            type: 'request',
            action: 'created',
            data: { auto: true, requestId: 'r-1', label: 'L', reviewers: [] },
          }),
        ),
      ),
    ).resolves.toEqual({ createdCount: 0 });

    expect(repository.insertMany).not.toHaveBeenCalled();
    expect(realtime.publishBatch).not.toHaveBeenCalled();
  });

  it('throws NonRetryableError when matched rule references a missing field', async () => {
    const { handler } = createHarness();
    await expect(
      handler.execute(
        new ProcessNotificationEventCommand(
          makeEnvelope({
            data: { itemId: 'item-1', assigneeId: 'u-target' },
          }),
        ),
      ),
    ).rejects.toThrow(NonRetryableError);
  });

  it('skips already-persisted (sourceEventId, userId) rows without duplicate publish', async () => {
    const { handler, inserted, published } = createHarness({
      existingUsers: ['u-target'],
    });
    const res = await handler.execute(
      new ProcessNotificationEventCommand(makeEnvelope()),
    );
    expect(res).toEqual({ createdCount: 0 });
    expect(inserted).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it('does not publish realtime if transaction commit fails', async () => {
    const { handler, realtime } = createHarness({ failCommit: true });
    await expect(
      handler.execute(new ProcessNotificationEventCommand(makeEnvelope())),
    ).rejects.toThrow('commit failed');
    expect(realtime.publishBatch).not.toHaveBeenCalled();
  });

  it('never fails the transaction when realtime publish throws', async () => {
    const { handler, inserted } = createHarness({ failRealtime: true });
    const res = await handler.execute(
      new ProcessNotificationEventCommand(makeEnvelope()),
    );
    expect(res).toEqual({ createdCount: 1 });
    expect(inserted).toHaveLength(1);
  });

  it('throws NonRetryableError on injected recipient userId (userA,userB) and on max recipients exceeded', async () => {
    const { handler } = createHarness();
    await expect(
      handler.execute(
        new ProcessNotificationEventCommand(
          makeEnvelope({
            data: {
              itemId: 'item-1',
              itemTitle: 'Write tests',
              assigneeId: 'userA,userB',
            },
          }),
        ),
      ),
    ).rejects.toThrow(NonRetryableError);

    const capped = createHarness({
      permissionError: new MaxRecipientsExceededError(),
      maxRecipients: 2,
    });
    await expect(
      capped.handler.execute(
        new ProcessNotificationEventCommand(
          makeEnvelope({
            type: 'request',
            action: 'created',
            data: { requestId: 'r-1', label: 'L', reviewers: [] },
          }),
        ),
      ),
    ).rejects.toThrow(NonRetryableError);
  });

  it('rethrows PermissionExpansionTimeoutError as retryable (not NonRetryableError)', async () => {
    const { handler, repository } = createHarness({
      permissionError: new PermissionExpansionTimeoutError(),
    });
    const promise = handler.execute(
      new ProcessNotificationEventCommand(
        makeEnvelope({
          type: 'request',
          action: 'created',
          data: { requestId: 'r-1', label: 'L', reviewers: [] },
        }),
      ),
    );
    await expect(promise).rejects.toBeInstanceOf(
      PermissionExpansionTimeoutError,
    );
    await expect(promise).rejects.not.toBeInstanceOf(NonRetryableError);
    expect(repository.insertMany).not.toHaveBeenCalled();
  });
});
