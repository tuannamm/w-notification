import {
  DatabaseError,
  paginate,
  type UnitOfWork,
} from '@lib-infrastructure/database';
import { PaginationError, type Page } from '@lib-infrastructure/pagination';
import type {
  MarkReadResult,
  NotificationListFilter,
  NotificationRepositoryPort,
} from '../../../application/ports/notification.ports';
import { notificationListSpec } from '../../../bootstrap/list-specs';
import { type Notification } from '../../../domain/models/notification';
import {
  NotificationStorage,
  type NotificationPersistenceEntity,
} from './notification-persistence.entity';
import { toDomain, toPersistence } from './notification.mapper';

function isTransientMongoError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    hasErrorLabel?: (label: string) => boolean;
    errorLabels?: unknown;
  };
  if (typeof candidate.hasErrorLabel === 'function') {
    try {
      if (candidate.hasErrorLabel('TransientTransactionError')) return true;
    } catch {
      // Fall back to errorLabels array check.
    }
  }
  return (
    Array.isArray(candidate.errorLabels) &&
    candidate.errorLabels.includes('TransientTransactionError')
  );
}

export class MongoNotificationRepository implements NotificationRepositoryPort {
  constructor(
    private readonly storage: NotificationStorage,
    private readonly uow?: Pick<UnitOfWork, 'currentSession'>,
  ) {}

  private get model() {
    return this.storage.getModel();
  }

  private async execute<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof PaginationError || error instanceof DatabaseError) {
        throw error;
      }
      const wrapped = new DatabaseError('Notification storage unavailable');
      if (isTransientMongoError(error)) {
        Object.defineProperty(wrapped, 'errorLabels', {
          value: ['TransientTransactionError'],
          enumerable: false,
          configurable: false,
        });
      }
      throw wrapped;
    }
  }

  async findExistingUserIdsBySourceEvent(
    sourceEventId: string,
    userIds: readonly string[],
  ): Promise<ReadonlySet<string>> {
    if (userIds.length === 0) {
      return new Set();
    }
    return this.execute(async () => {
      const docs = await this.model.collection
        .find(
          { sourceEventId, userId: { $in: [...userIds] } },
          {
            projection: { _id: 0, userId: 1 },
            session: this.uow?.currentSession(),
          },
        )
        .toArray();
      const existing = new Set<string>();
      for (const doc of docs) {
        if (typeof doc.userId === 'string') {
          existing.add(doc.userId);
        }
      }
      return existing;
    });
  }

  async insertMany(records: readonly Notification[]): Promise<void> {
    if (records.length === 0) {
      return;
    }
    // The unique event/user index enforces deduplication across concurrent consumers.
    await this.execute(() =>
      this.model.collection.insertMany(records.map(toPersistence) as any[], {
        ordered: true,
        session: this.uow?.currentSession(),
      }),
    );
  }

  async list(
    userId: string,
    filter: NotificationListFilter,
  ): Promise<Page<Notification>> {
    if (filter.order !== undefined && filter.order !== 'desc') {
      throw new PaginationError(
        'INVALID_SORT',
        'Only descending createdAt order is supported',
      );
    }

    const mongoFilter: Record<string, unknown> = {};
    if (filter.unread === true) {
      mongoFilter.readAt = null;
    } else if (filter.unread === false) {
      mongoFilter.readAt = { $ne: null };
    }

    return this.execute(() =>
      paginate<Notification, NotificationPersistenceEntity>(this.model, {
        spec: notificationListSpec,
        request: {
          sort: filter.sort,
          order: filter.order,
          limit: filter.limit,
          cursor: filter.cursor,
          anchor: filter.anchor,
        },
        baseScope: { userId },
        filter: mongoFilter,
        map: toDomain,
      }),
    );
  }

  async countUnread(userId: string): Promise<number> {
    return this.execute(() =>
      this.model.collection.countDocuments(
        { userId, readAt: null },
        { session: this.uow?.currentSession() },
      ),
    );
  }

  async markRead(
    userId: string,
    id: string,
    readAt: Date,
  ): Promise<MarkReadResult | null> {
    return this.execute(async () => {
      const session = this.uow?.currentSession();
      // This conditional update atomically preserves the first read timestamp.
      const updated = await this.model
        .findOneAndUpdate(
          { _id: id, userId, readAt: null },
          { $set: { readAt } },
          { returnDocument: 'after', session },
        )
        .lean()
        .exec();

      if (updated) {
        return {
          record: toDomain(updated as NotificationPersistenceEntity),
          changed: true,
        };
      }

      const existing = await this.model
        .findOne({ _id: id, userId })
        .session(session ?? null)
        .lean()
        .exec();

      if (!existing) {
        return null;
      }

      return {
        record: toDomain(existing as NotificationPersistenceEntity),
        changed: false,
      };
    });
  }

  async markAllRead(userId: string, readAt: Date): Promise<number> {
    return this.execute(async () => {
      // MongoDB applies the unread guard atomically for each matching document.
      const result = await this.model.collection.updateMany(
        { userId, readAt: null },
        { $set: { readAt } },
        { session: this.uow?.currentSession() },
      );
      return result.modifiedCount;
    });
  }

  async deleteById(userId: string, id: string): Promise<boolean> {
    return this.execute(async () => {
      // The user guard enforces ownership atomically with deletion.
      const result = await this.model
        .deleteOne({ _id: id, userId }, { session: this.uow?.currentSession() })
        .exec();
      return result.deletedCount > 0;
    });
  }

  async deleteAll(userId: string): Promise<number> {
    return this.execute(async () => {
      const result = await this.model.collection.deleteMany(
        { userId },
        { session: this.uow?.currentSession() },
      );
      return result.deletedCount;
    });
  }
}
