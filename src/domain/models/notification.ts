export interface NotificationLink {
  readonly type: string;
  readonly id: string;
}

export interface NotificationRecord {
  readonly _id: string;
  readonly userId: string;
  readonly template: string;
  readonly title: string;
  readonly body: string;
  readonly params: Readonly<Record<string, string | number>>;
  readonly link?: NotificationLink;
  readonly source: string;
  readonly sourceEventId: string;
  readonly createdAt: Date;
  readonly readAt: Date | null;
}

export interface NotificationView {
  readonly id: string;
  readonly userId: string;
  readonly template: string;
  readonly title: string;
  readonly body: string;
  readonly params: Readonly<Record<string, string | number>>;
  readonly link?: NotificationLink;
  readonly source: string;
  readonly sourceEventId: string;
  readonly createdAt: string;
  readonly readAt: string | null;
}

export type NotificationRealtimeEvent =
  | {
      readonly kind: 'created';
      readonly notification: NotificationView;
    }
  | {
      readonly kind: 'read';
      readonly id: string;
      readonly readAt: string;
    }
  | {
      readonly kind: 'read_all';
      readonly readAt: string;
      readonly updatedCount: number;
    }
  | {
      readonly kind: 'deleted';
      readonly id: string;
    }
  | {
      readonly kind: 'deleted_all';
      readonly deletedCount: number;
    };

function toIsoString(value: Date | string): string {
  return value instanceof Date
    ? value.toISOString()
    : new Date(value).toISOString();
}

export function toNotificationView(
  record: NotificationRecord,
): NotificationView {
  return {
    id: record._id,
    userId: record.userId,
    template: record.template,
    title: record.title,
    body: record.body,
    params: { ...record.params },
    ...(record.link !== undefined
      ? { link: { type: record.link.type, id: record.link.id } }
      : {}),
    source: record.source,
    sourceEventId: record.sourceEventId,
    createdAt: toIsoString(record.createdAt),
    readAt: record.readAt !== null ? toIsoString(record.readAt) : null,
  };
}
