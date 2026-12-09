import type { Page, SortOrder } from '@lib-infrastructure/pagination';
import type {
  NotificationRealtimeEvent,
  NotificationRecord,
  NotificationView,
} from '../../domain/models/notification';

export interface NotificationListFilter {
  readonly sort?: string;
  readonly order?: SortOrder;
  readonly limit?: number;
  readonly cursor?: string;
  readonly anchor?: string;
  readonly unread?: boolean;
}

export interface MarkReadResult {
  readonly record: NotificationRecord;
  readonly changed: boolean;
}

export interface NotificationRepositoryPort {
  findExistingUserIdsBySourceEvent(
    sourceEventId: string,
    userIds: readonly string[],
  ): Promise<ReadonlySet<string>>;
  insertMany(records: readonly NotificationRecord[]): Promise<void>;
  list(
    userId: string,
    filter: NotificationListFilter,
  ): Promise<Page<NotificationView>>;
  countUnread(userId: string): Promise<number>;
  markRead(
    userId: string,
    id: string,
    readAt: Date,
  ): Promise<MarkReadResult | null>;
  markAllRead(userId: string, readAt: Date): Promise<number>;
  deleteById(userId: string, id: string): Promise<boolean>;
  deleteAll(userId: string): Promise<number>;
}

export interface ListPermissionRecipientsOptions {
  readonly deadlineMs?: number;
  readonly maxRecipients?: number;
}

export interface PermissionRecipientsPort {
  listUserIdsByPermission(
    permission: string,
    options?: ListPermissionRecipientsOptions,
  ): Promise<readonly string[]>;
}

export interface RealtimePublishItem {
  readonly userId: string;
  readonly event: NotificationRealtimeEvent;
}

export interface NotificationRealtimePublisherPort {
  publishToUser(
    userId: string,
    event: NotificationRealtimeEvent,
  ): Promise<void>;
  publishBatch(items: readonly RealtimePublishItem[]): Promise<void>;
}

export interface TransactionRunnerPort {
  run<T>(fn: () => Promise<T>): Promise<T>;
  afterCommit(cb: () => void | Promise<void>): void;
}

export interface ClockPort {
  now(): Date;
}

export interface IdGeneratorPort {
  next(): string;
}
