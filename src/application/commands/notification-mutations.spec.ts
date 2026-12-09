import type { GatewayActor } from '@lib-infrastructure/gateway-rpc';
import type { NotificationRecord } from '../../domain/models/notification';
import { ApplicationError } from '../errors/application-error';
import type {
  NotificationRealtimePublisherPort,
  NotificationRepositoryPort,
} from '../ports/notification.ports';
import {
  CountUnreadNotificationsHandler,
  CountUnreadNotificationsQuery,
  ListNotificationsHandler,
  ListNotificationsQuery,
} from '../queries/notification.queries';
import {
  DeleteAllNotificationsCommand,
  DeleteAllNotificationsHandler,
  DeleteNotificationCommand,
  DeleteNotificationHandler,
  MarkAllNotificationsReadCommand,
  MarkAllNotificationsReadHandler,
  MarkNotificationReadCommand,
  MarkNotificationReadHandler,
} from './notification-mutations.commands';

describe('Notification RPC mutation and query handlers', () => {
  const actor: GatewayActor = {
    userId: 'u-owner',
    issuer: 'http://idp.local/realms/test',
    permissions: new Set(),
  };

  const sampleRecord: NotificationRecord = {
    _id: '11111111-1111-4111-8111-111111111111',
    userId: 'u-owner',
    template: 'item.assigned',
    title: 'Assigned',
    body: 'Body',
    params: { itemTitle: 'Item 1' },
    source: 'svc-a',
    sourceEventId: 'evt-1',
    createdAt: new Date('2026-12-09T09:00:00.000Z'),
    readAt: new Date('2026-12-09T10:00:00.000Z'),
  };

  function createDeps() {
    const repository: jest.Mocked<NotificationRepositoryPort> = {
      findExistingUserIdsBySourceEvent: jest.fn(),
      insertMany: jest.fn(),
      list: jest.fn(),
      countUnread: jest.fn(),
      markRead: jest.fn(),
      markAllRead: jest.fn(),
      deleteById: jest.fn(),
      deleteAll: jest.fn(),
    };
    const realtime: jest.Mocked<NotificationRealtimePublisherPort> = {
      publishToUser: jest.fn().mockResolvedValue(undefined),
      publishBatch: jest.fn().mockResolvedValue(undefined),
    };
    const now = new Date('2026-12-09T10:00:00.000Z');
    const clock = { now: () => now };
    return { repository, realtime, clock, now };
  }

  it('scopes list and unreadCount strictly to actor.userId', async () => {
    const { repository } = createDeps();
    repository.list.mockResolvedValue({
      items: [],
      pageInfo: {
        limit: 20,
        hasNext: false,
        hasPrev: false,
        nextCursor: null,
        prevCursor: null,
      },
    });
    repository.countUnread.mockResolvedValue(5);

    const listHandler = new ListNotificationsHandler(repository);
    await listHandler.execute(
      new ListNotificationsQuery(actor, { unread: true, limit: 10 }),
    );
    expect(repository.list).toHaveBeenCalledWith('u-owner', {
      unread: true,
      limit: 10,
    });

    const countHandler = new CountUnreadNotificationsHandler(repository);
    await expect(
      countHandler.execute(new CountUnreadNotificationsQuery(actor)),
    ).resolves.toEqual({ count: 5 });
    expect(repository.countUnread).toHaveBeenCalledWith('u-owner');
  });

  it('markRead throws 404 NOTIFICATION_NOT_FOUND for missing or other user notification', async () => {
    const { repository, realtime, clock } = createDeps();
    repository.markRead.mockResolvedValue(null);

    const handler = new MarkNotificationReadHandler(
      repository,
      realtime,
      clock,
    );
    await expect(
      handler.execute(
        new MarkNotificationReadCommand(actor, sampleRecord._id),
      ),
    ).rejects.toMatchObject({
      name: 'ApplicationError',
      code: 'NOTIFICATION_NOT_FOUND',
    });
    expect(realtime.publishToUser).not.toHaveBeenCalled();
  });

  it('markRead emits realtime read only when newly marked read', async () => {
    const { repository, realtime, clock } = createDeps();
    const handler = new MarkNotificationReadHandler(
      repository,
      realtime,
      clock,
    );

    repository.markRead.mockResolvedValueOnce({
      record: sampleRecord,
      changed: true,
    });
    const view1 = await handler.execute(
      new MarkNotificationReadCommand(actor, sampleRecord._id),
    );
    expect(view1.readAt).toBe('2026-12-09T10:00:00.000Z');
    expect(realtime.publishToUser).toHaveBeenCalledWith('u-owner', {
      kind: 'read',
      id: sampleRecord._id,
      readAt: '2026-12-09T10:00:00.000Z',
    });

    realtime.publishToUser.mockClear();
    repository.markRead.mockResolvedValueOnce({
      record: sampleRecord,
      changed: false,
    });
    await handler.execute(
      new MarkNotificationReadCommand(actor, sampleRecord._id),
    );
    expect(realtime.publishToUser).not.toHaveBeenCalled();
  });

  it('markAllRead updates all unread for actor and emits read_all', async () => {
    const { repository, realtime, clock, now } = createDeps();
    repository.markAllRead.mockResolvedValue(3);
    const handler = new MarkAllNotificationsReadHandler(
      repository,
      realtime,
      clock,
    );

    await expect(
      handler.execute(new MarkAllNotificationsReadCommand(actor)),
    ).resolves.toEqual({
      updatedCount: 3,
      readAt: now.toISOString(),
    });
    expect(repository.markAllRead).toHaveBeenCalledWith('u-owner', now);
    expect(realtime.publishToUser).toHaveBeenCalledWith('u-owner', {
      kind: 'read_all',
      readAt: now.toISOString(),
      updatedCount: 3,
    });
  });

  it('delete throws 404 for another user notification and emits deleted on success', async () => {
    const { repository, realtime } = createDeps();
    const handler = new DeleteNotificationHandler(repository, realtime);

    repository.deleteById.mockResolvedValueOnce(false);
    await expect(
      handler.execute(new DeleteNotificationCommand(actor, sampleRecord._id)),
    ).rejects.toBeInstanceOf(ApplicationError);
    expect(realtime.publishToUser).not.toHaveBeenCalled();

    repository.deleteById.mockResolvedValueOnce(true);
    await expect(
      handler.execute(new DeleteNotificationCommand(actor, sampleRecord._id)),
    ).resolves.toEqual({ deleted: true });
    expect(realtime.publishToUser).toHaveBeenCalledWith('u-owner', {
      kind: 'deleted',
      id: sampleRecord._id,
    });
  });

  it('deleteAll deletes only actor notifications and emits deleted_all', async () => {
    const { repository, realtime } = createDeps();
    repository.deleteAll.mockResolvedValue(4);
    const handler = new DeleteAllNotificationsHandler(repository, realtime);

    await expect(
      handler.execute(new DeleteAllNotificationsCommand(actor)),
    ).resolves.toEqual({ deletedCount: 4 });
    expect(repository.deleteAll).toHaveBeenCalledWith('u-owner');
    expect(realtime.publishToUser).toHaveBeenCalledWith('u-owner', {
      kind: 'deleted_all',
      deletedCount: 4,
    });
  });
});
