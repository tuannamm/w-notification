export interface NotificationLink {
  readonly type: string;
  readonly id: string;
}

export interface NotificationState {
  readonly id: string;
  readonly userId: string;
  readonly template: string;
  readonly title: string;
  readonly body: string;
  readonly content?: Readonly<
    Record<string, { readonly title: string; readonly body: string }>
  >;
  readonly params: Readonly<Record<string, string | number>>;
  readonly link?: NotificationLink;
  readonly source: string;
  readonly sourceEventId: string;
  readonly createdAt: Date;
  readonly readAt: Date | null;
}

function copyState(state: NotificationState): NotificationState {
  return {
    ...state,
    ...(state.content
      ? {
          content: Object.fromEntries(
            Object.entries(state.content).map(([locale, item]) => [
              locale,
              { ...item },
            ]),
          ),
        }
      : {}),
    params: { ...state.params },
    ...(state.link === undefined ? {} : { link: { ...state.link } }),
    createdAt: new Date(state.createdAt),
    readAt: state.readAt === null ? null : new Date(state.readAt),
  };
}

export class Notification {
  private constructor(private state: NotificationState) {}

  static create(state: NotificationState): Notification {
    return new Notification(copyState(state));
  }

  static reconstitute(state: NotificationState): Notification {
    return new Notification(copyState(state));
  }

  get id(): string {
    return this.state.id;
  }
  get userId(): string {
    return this.state.userId;
  }

  markRead(readAt: Date): boolean {
    if (this.state.readAt !== null) return false;
    this.state = { ...this.state, readAt: new Date(readAt) };
    return true;
  }

  canDelete(userId: string): boolean {
    return this.state.userId === userId;
  }

  snapshot(): Readonly<NotificationState> {
    return copyState(this.state);
  }
}

export interface NotificationView {
  readonly id: string;
  readonly userId: string;
  readonly template: string;
  readonly title: string;
  readonly body: string;
  readonly content?: Readonly<
    Record<string, { readonly title: string; readonly body: string }>
  >;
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
  notification: Notification,
): NotificationView {
  const record = notification.snapshot();
  return {
    id: record.id,
    userId: record.userId,
    template: record.template,
    title: record.title,
    body: record.body,
    ...(record.content ? { content: record.content } : {}),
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
