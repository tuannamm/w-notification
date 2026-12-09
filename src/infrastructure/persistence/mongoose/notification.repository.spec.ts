import { DatabaseError } from '@lib-infrastructure/database';
import { PaginationError } from '@lib-infrastructure/pagination';
import { mapNotificationError } from '../../../presentation/tcp/filters/notification-error.filter';
import { MongoNotificationRepository } from './notification.repository';

describe('MongoNotificationRepository error wrapping', () => {
  function createBrokenRepo(rawError: unknown) {
    const fail = () => Promise.reject(rawError);
    const chain = {
      session: () => chain,
      lean: () => chain,
      exec: fail,
    };
    const collection = {
      find: () => ({ toArray: fail }),
      insertMany: fail,
      countDocuments: fail,
      updateMany: fail,
      deleteMany: fail,
    };
    const model = {
      collection,
      db: undefined,
      schema: { path: () => undefined },
      find: () => chain,
      findOne: () => chain,
      findOneAndUpdate: () => chain,
      deleteOne: () => ({ exec: fail }),
    };
    const connection = {
      models: { Notification_notifications: model },
    };
    return new MongoNotificationRepository(
      connection as any,
      'notifications',
    );
  }

  it('wraps Mongo driver errors into DatabaseError (503 DEPENDENCY_UNAVAILABLE)', async () => {
    const driverErr = new Error('topology was destroyed');
    const repo = createBrokenRepo(driverErr);

    for (const op of [
      () => repo.findExistingUserIdsBySourceEvent('e-1', ['u-1']),
      () =>
        repo.insertMany([
          {
            _id: 'n-1',
            userId: 'u-1',
            template: 't',
            title: 'T',
            body: 'B',
            params: {},
            source: 's',
            sourceEventId: 'e-1',
            createdAt: new Date(),
            readAt: null,
          },
        ]),
      () => repo.list('u-1', {}),
      () => repo.countUnread('u-1'),
      () => repo.markRead('u-1', 'n-1', new Date()),
      () => repo.markAllRead('u-1', new Date()),
      () => repo.deleteById('u-1', 'n-1'),
      () => repo.deleteAll('u-1'),
    ]) {
      let caught: unknown;
      try {
        await op();
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(DatabaseError);
      expect(mapNotificationError(caught)).toEqual({
        statusCode: 503,
        code: 'DEPENDENCY_UNAVAILABLE',
        message: 'Notification storage unavailable',
      });
    }
  });

  it('preserves TransientTransactionError label on wrapped DatabaseError and passes PaginationError through', async () => {
    const transientErr = Object.assign(new Error('write conflict'), {
      errorLabels: ['TransientTransactionError'],
    });
    const repo = createBrokenRepo(transientErr);
    let caught: unknown;
    try {
      await repo.countUnread('u-1');
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DatabaseError);
    expect((caught as { errorLabels?: string[] }).errorLabels).toEqual([
      'TransientTransactionError',
    ]);

    await expect(repo.list('u-1', { order: 'asc' })).rejects.toBeInstanceOf(
      PaginationError,
    );
  });
});
