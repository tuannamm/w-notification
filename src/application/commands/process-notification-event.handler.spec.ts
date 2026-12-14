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

  describe('task.due_soon localized notifications & recipients', () => {
    function createDueSoonHarness(options?: { existingUsers?: string[] }) {
      const viTemplates = parseTemplates({
        'task.due_soon': {
          title: 'Task sắp đến hạn',
          body: '{{taskKey}} “{{title}}” còn {{daysLeft}} ngày đến hạn ({{dueDate}})',
          format: {
            dueDate: { type: 'date', style: 'dd/MM' },
          },
        },
      });
      const enTemplates = parseTemplates({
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
            dueDate: { type: 'date', locale: 'en', style: 'monthDay' },
          },
        },
      });
      const dueSoonRules = parseRules(
        [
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
            link: { type: 'task', id: 'data.taskId' },
          },
        ],
        viTemplates,
      );

      const inserted: Notification[] = [];
      const published: unknown[] = [];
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
          published.push(...items);
        }),
      };
      const afterCommitCbs: Array<() => void | Promise<void>> = [];
      const uow = {
        run: jest.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
          const res = await fn();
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
        maxRecipients: 5_000,
        locales: ['vi', 'en'],
      };
      let seq = 0;
      const handler = new ProcessNotificationEventHandler(
        dueSoonRules,
        new Map([
          ['vi', viTemplates],
          ['en', enTemplates],
        ]),
        new RecipientExpander(undefined, config),
        repository,
        realtime,
        uow as any,
        { now: () => new Date('2026-12-13T01:00:00.000Z') },
        { next: () => `due-notif-${++seq}` },
        config,
      );
      return { handler, inserted, published, repository, realtime };
    }

    function makeDueSoonEnvelope(
      dataOverrides: Record<string, unknown> = {},
      envelopeOverrides: Partial<ConsumedEnvelope<Record<string, unknown>>> = {},
    ): ConsumedEnvelope<Record<string, unknown>> {
      return {
        id: 'evt-due-1',
        type: 'task',
        action: 'due_soon',
        version: 1,
        source: 'w-resource-management',
        occurredAt: '2026-12-13T01:00:00.000Z',
        correlationId: 'corr-due-1',
        actor: { type: 'system', id: 'w-resource-management' },
        data: {
          taskId: 'task-12',
          taskKey: 'PRJ-12',
          title: 'Hoàn thiện API',
          projectId: 'proj-1',
          projectName: 'Alpha',
          dueDate: '2026-12-15',
          daysLeft: 2,
          assigneeId: 'u-assignee',
          managerId: 'u-pm',
          ...dataOverrides,
        },
        ...envelopeOverrides,
      };
    }

    it('notifies both assignee and project manager with localized vi/en content and task link', async () => {
      const { handler, inserted, published } = createDueSoonHarness();
      const res = await handler.execute(
        new ProcessNotificationEventCommand(makeDueSoonEnvelope()),
      );

      expect(res).toEqual({ createdCount: 2 });
      expect(inserted.map((n) => n.userId)).toEqual(['u-assignee', 'u-pm']);
      const expectedContent = {
        vi: {
          title: 'Task sắp đến hạn',
          body: 'PRJ-12 “Hoàn thiện API” còn 2 ngày đến hạn (15/12)',
        },
        en: {
          title: 'Task due soon',
          body: 'PRJ-12 “Hoàn thiện API” is due in 2 days (Dec 15)',
        },
      };
      for (const record of inserted) {
        expect(record.snapshot()).toMatchObject({
          template: 'task.due_soon',
          title: expectedContent.vi.title,
          body: expectedContent.vi.body,
          content: expectedContent,
          link: { type: 'task', id: 'task-12' },
        });
      }
      expect(published).toHaveLength(2);
    });

    it('notifies only PM when assigneeId is null and formats singular day in en', async () => {
      const { handler, inserted, published } = createDueSoonHarness();
      const res = await handler.execute(
        new ProcessNotificationEventCommand(
          makeDueSoonEnvelope({ assigneeId: null, daysLeft: 1 }),
        ),
      );

      expect(res).toEqual({ createdCount: 1 });
      expect(inserted).toHaveLength(1);
      expect(inserted[0].userId).toBe('u-pm');
      expect(inserted[0].snapshot().content).toEqual({
        vi: {
          title: 'Task sắp đến hạn',
          body: 'PRJ-12 “Hoàn thiện API” còn 1 ngày đến hạn (15/12)',
        },
        en: {
          title: 'Task due soon',
          body: 'PRJ-12 “Hoàn thiện API” is due in 1 day (Dec 15)',
        },
      });
      expect(published).toHaveLength(1);
    });

    it('deduplicates when assignee and PM are the same user', async () => {
      const { handler, inserted, published } = createDueSoonHarness();
      const res = await handler.execute(
        new ProcessNotificationEventCommand(
          makeDueSoonEnvelope({ assigneeId: 'u-pm', managerId: 'u-pm' }),
        ),
      );

      expect(res).toEqual({ createdCount: 1 });
      expect(inserted.map((n) => n.userId)).toEqual(['u-pm']);
      expect(published).toHaveLength(1);
    });

    it('produces zero notifications when both assigneeId and managerId are null', async () => {
      const { handler, repository, realtime } = createDueSoonHarness();
      const res = await handler.execute(
        new ProcessNotificationEventCommand(
          makeDueSoonEnvelope({ assigneeId: null, managerId: null }),
        ),
      );

      expect(res).toEqual({ createdCount: 0 });
      expect(repository.insertMany).not.toHaveBeenCalled();
      expect(realtime.publishBatch).not.toHaveBeenCalled();
    });

    it('retains user recipients when excludeActor is false even if actor matches recipient', async () => {
      const { handler, inserted } = createDueSoonHarness();
      const res = await handler.execute(
        new ProcessNotificationEventCommand(
          makeDueSoonEnvelope(
            { assigneeId: 'u-pm', managerId: 'u-pm' },
            { actor: { type: 'user', id: 'u-pm' } },
          ),
        ),
      );

      expect(res).toEqual({ createdCount: 1 });
      expect(inserted.map((n) => n.userId)).toEqual(['u-pm']);
    });

    it('skips redelivered recipients already recorded for sourceEventId', async () => {
      const { handler, inserted, published } = createDueSoonHarness({
        existingUsers: ['u-assignee', 'u-pm'],
      });
      const res = await handler.execute(
        new ProcessNotificationEventCommand(makeDueSoonEnvelope()),
      );

      expect(res).toEqual({ createdCount: 0 });
      expect(inserted).toHaveLength(0);
      expect(published).toHaveLength(0);
    });
  });

  describe('export.completed and export.failed notifications', () => {
    function createExportHarness(options?: { existingUsers?: string[] }) {
      const viTemplates = parseTemplates({
        'export.completed': {
          title: 'Xuất dữ liệu hoàn tất',
          body: 'Tệp {{fileName}} ({{rowCount}} dòng) đã sẵn sàng để tải xuống',
        },
        'export.failed': {
          title: 'Xuất dữ liệu thất bại',
          body: 'Không thể xuất dữ liệu {{type}} ({{format}}): {{errorCode}}',
          select: {
            errorCode: {
              field: 'data.errorCode',
              values: {
                FORBIDDEN: 'Bạn không có quyền xuất dữ liệu này.',
                EXPORT_TOO_LARGE: 'Dữ liệu xuất vượt quá giới hạn dung lượng hoặc số dòng.',
                SOURCE_UNAVAILABLE: 'Nguồn dữ liệu tạm thời không khả dụng; vui lòng thử lại sau.',
                EXPORT_FAILED: 'Đã xảy ra lỗi khi tạo tệp xuất.',
              },
            },
          },
        },
      });
      const enTemplates = parseTemplates({
        'export.completed': {
          title: 'Export ready',
          body: 'File {{fileName}} ({{rowCount}}) is ready to download',
          format: {
            rowCount: {
              type: 'plural',
              locale: 'en',
              one: '{{value}} row',
              other: '{{value}} rows',
            },
          },
        },
        'export.failed': {
          title: 'Export failed',
          body: 'Could not export {{type}} ({{format}}): {{errorCode}}',
          select: {
            errorCode: {
              field: 'data.errorCode',
              values: {
                FORBIDDEN: 'You do not have permission to export this data.',
                EXPORT_TOO_LARGE: 'The export exceeds the maximum size or row limit.',
                SOURCE_UNAVAILABLE: 'The data source is temporarily unavailable; please try again later.',
                EXPORT_FAILED: 'An error occurred while generating the export file.',
              },
            },
          },
        },
      });
      const exportRules = parseRules(
        [
          {
            event: 'export.completed',
            version: 1,
            recipients: [{ fromField: 'data.requestedBy' }],
            excludeActor: false,
            template: 'export.completed',
            params: {
              exportId: 'data.exportId',
              type: 'data.type',
              format: 'data.format',
              rowCount: 'data.rowCount',
              fileName: 'data.fileName',
            },
            link: { type: 'export', id: 'data.exportId' },
          },
          {
            event: 'export.failed',
            version: 1,
            recipients: [{ fromField: 'data.requestedBy' }],
            excludeActor: false,
            template: 'export.failed',
            params: {
              exportId: 'data.exportId',
              type: 'data.type',
              format: 'data.format',
              errorCode: 'data.errorCode',
            },
            link: { type: 'export', id: 'data.exportId' },
          },
        ],
        viTemplates,
      );

      const inserted: Notification[] = [];
      const published: Array<{ userId: string; event: unknown }> = [];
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
          published.push(...(items as Array<{ userId: string; event: unknown }>));
        }),
      };
      const afterCommitCbs: Array<() => void | Promise<void>> = [];
      const uow = {
        run: jest.fn(async <T>(fn: () => Promise<T>): Promise<T> => {
          const res = await fn();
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
        maxRecipients: 5_000,
        locales: ['vi', 'en'],
      };
      let seq = 0;
      const handler = new ProcessNotificationEventHandler(
        exportRules,
        new Map([
          ['vi', viTemplates],
          ['en', enTemplates],
        ]),
        new RecipientExpander(undefined, config),
        repository,
        realtime,
        uow as any,
        { now: () => new Date('2026-12-14T12:00:00.000Z') },
        { next: () => `dx-notif-${++seq}` },
        config,
      );
      return { handler, inserted, published, repository, realtime };
    }

    it('delivers exportId, type, format, fileName and export link in both persisted and realtime export.completed notifications', async () => {
      const { handler, inserted, published } = createExportHarness();
      const envelope: ConsumedEnvelope<Record<string, unknown>> = {
        id: 'dx-evt-export-1',
        type: 'export',
        action: 'completed',
        version: 1,
        source: 'w-data-export',
        occurredAt: '2026-12-14T12:00:00.000Z',
        correlationId: 'dx-export-1',
        actor: { type: 'user', id: 'dx-user-1' },
        data: {
          exportId: 'dx-export-1',
          type: 'project-tasks',
          format: 'xlsx',
          rowCount: 1,
          fileName: 'dx-project-tasks-20261214-1200.xlsx',
          requestedBy: 'dx-user-1',
        },
      };

      const res = await handler.execute(
        new ProcessNotificationEventCommand(envelope),
      );

      expect(res).toEqual({ createdCount: 1 });
      const expectedParams = {
        exportId: 'dx-export-1',
        type: 'project-tasks',
        format: 'xlsx',
        rowCount: 1,
        fileName: 'dx-project-tasks-20261214-1200.xlsx',
      };
      const expectedContent = {
        vi: {
          title: 'Xuất dữ liệu hoàn tất',
          body: 'Tệp dx-project-tasks-20261214-1200.xlsx (1 dòng) đã sẵn sàng để tải xuống',
        },
        en: {
          title: 'Export ready',
          body: 'File dx-project-tasks-20261214-1200.xlsx (1 row) is ready to download',
        },
      };

      expect(inserted).toHaveLength(1);
      expect(inserted[0].snapshot()).toMatchObject({
        userId: 'dx-user-1',
        template: 'export.completed',
        title: expectedContent.vi.title,
        body: expectedContent.vi.body,
        content: expectedContent,
        params: expectedParams,
        link: { type: 'export', id: 'dx-export-1' },
      });

      expect(published).toEqual([
        {
          userId: 'dx-user-1',
          event: {
            kind: 'created',
            notification: expect.objectContaining({
              id: 'dx-notif-1',
              userId: 'dx-user-1',
              template: 'export.completed',
              content: expectedContent,
              params: expectedParams,
              link: { type: 'export', id: 'dx-export-1' },
            }),
          },
        },
      ]);
    });

    it('delivers exportId, type, format, raw errorCode and localized failure message in persisted and realtime export.failed notifications', async () => {
      const { handler, inserted, published } = createExportHarness();
      const envelope: ConsumedEnvelope<Record<string, unknown>> = {
        id: 'dx-evt-export-2',
        type: 'export',
        action: 'failed',
        version: 1,
        source: 'w-data-export',
        occurredAt: '2026-12-14T12:01:00.000Z',
        correlationId: 'dx-export-2',
        actor: { type: 'user', id: 'dx-user-1' },
        data: {
          exportId: 'dx-export-2',
          type: 'project-tasks',
          format: 'csv',
          errorCode: 'EXPORT_TOO_LARGE',
          requestedBy: 'dx-user-1',
        },
      };

      const res = await handler.execute(
        new ProcessNotificationEventCommand(envelope),
      );

      expect(res).toEqual({ createdCount: 1 });
      const expectedParams = {
        exportId: 'dx-export-2',
        type: 'project-tasks',
        format: 'csv',
        errorCode: 'EXPORT_TOO_LARGE',
      };
      const expectedContent = {
        vi: {
          title: 'Xuất dữ liệu thất bại',
          body: 'Không thể xuất dữ liệu project-tasks (csv): Dữ liệu xuất vượt quá giới hạn dung lượng hoặc số dòng.',
        },
        en: {
          title: 'Export failed',
          body: 'Could not export project-tasks (csv): The export exceeds the maximum size or row limit.',
        },
      };

      expect(inserted).toHaveLength(1);
      expect(inserted[0].snapshot()).toMatchObject({
        userId: 'dx-user-1',
        template: 'export.failed',
        content: expectedContent,
        params: expectedParams,
        link: { type: 'export', id: 'dx-export-2' },
      });
      expect(published).toEqual([
        {
          userId: 'dx-user-1',
          event: {
            kind: 'created',
            notification: expect.objectContaining({
              template: 'export.failed',
              content: expectedContent,
              params: expectedParams,
              link: { type: 'export', id: 'dx-export-2' },
            }),
          },
        },
      ]);
    });

    it('skips redelivered export.completed notifications already recorded for sourceEventId', async () => {
      const { handler, inserted, published } = createExportHarness({
        existingUsers: ['dx-user-1'],
      });
      const res = await handler.execute(
        new ProcessNotificationEventCommand({
          id: 'dx-evt-export-1',
          type: 'export',
          action: 'completed',
          version: 1,
          source: 'w-data-export',
          occurredAt: '2026-12-14T12:00:00.000Z',
          correlationId: 'dx-export-1',
          actor: { type: 'user', id: 'dx-user-1' },
          data: {
            exportId: 'dx-export-1',
            type: 'projects',
            format: 'csv',
            rowCount: 3,
            fileName: 'dx-projects-20261214-1200.csv',
            requestedBy: 'dx-user-1',
          },
        }),
      );

      expect(res).toEqual({ createdCount: 0 });
      expect(inserted).toHaveLength(0);
      expect(published).toHaveLength(0);
    });
  });
});
