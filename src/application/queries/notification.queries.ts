import { Inject } from '@nestjs/common';
import { QueryHandler, type IQueryHandler } from '@nestjs/cqrs';
import type { GatewayActor } from '@lib-infrastructure/gateway-rpc';
import type { Page } from '@lib-infrastructure/pagination';
import { NOTIFICATION_REPOSITORY } from '../../bootstrap/tokens';
import {
  toNotificationView,
  type NotificationView,
} from '../../domain/models/notification';
import type {
  NotificationListFilter,
  NotificationRepositoryPort,
} from '../ports/notification.ports';

export class ListNotificationsQuery {
  constructor(
    readonly actor: GatewayActor,
    readonly filter: NotificationListFilter,
  ) {}
}

export class CountUnreadNotificationsQuery {
  constructor(readonly actor: GatewayActor) {}
}

export interface UnreadCountResult {
  readonly count: number;
}

@QueryHandler(ListNotificationsQuery)
export class ListNotificationsHandler implements IQueryHandler<
  ListNotificationsQuery,
  Page<NotificationView>
> {
  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
  ) {}

  async execute(
    query: ListNotificationsQuery,
  ): Promise<Page<NotificationView>> {
    const page = await this.repository.list(query.actor.userId, query.filter);
    return { ...page, items: page.items.map(toNotificationView) };
  }
}

@QueryHandler(CountUnreadNotificationsQuery)
export class CountUnreadNotificationsHandler implements IQueryHandler<
  CountUnreadNotificationsQuery,
  UnreadCountResult
> {
  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
  ) {}

  async execute(
    query: CountUnreadNotificationsQuery,
  ): Promise<UnreadCountResult> {
    const count = await this.repository.countUnread(query.actor.userId);
    return { count };
  }
}
