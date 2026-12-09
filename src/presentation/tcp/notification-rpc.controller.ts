import { Controller, UseFilters } from '@nestjs/common';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import { MessagePattern, Payload } from '@nestjs/microservices';
import type { GatewayActor } from '@lib-infrastructure/gateway-rpc';
import { CurrentActor } from '@lib-infrastructure/gateway-rpc/worker';
import type { Page } from '@lib-infrastructure/pagination';
import {
  DeleteAllNotificationsCommand,
  DeleteNotificationCommand,
  MarkAllNotificationsReadCommand,
  MarkNotificationReadCommand,
  type DeleteAllNotificationsResult,
  type DeleteNotificationResult,
  type MarkAllReadResult,
} from '../../application/commands/notification-mutations.commands';
import {
  CountUnreadNotificationsQuery,
  ListNotificationsQuery,
  type UnreadCountResult,
} from '../../application/queries/notification.queries';
import type { NotificationView } from '../../domain/models/notification';
import {
  ListNotificationsInput,
  NotificationIdInput,
} from './dto/notification.inputs';
import { NotificationErrorFilter } from './filters/notification-error.filter';

@Controller()
@UseFilters(NotificationErrorFilter)
export class NotificationRpcController {
  constructor(
    private readonly commandBus: CommandBus,
    private readonly queryBus: QueryBus,
  ) {}

  @MessagePattern('notification.list')
  list(
    @Payload() input: ListNotificationsInput,
    @CurrentActor() actor: GatewayActor,
  ): Promise<Page<NotificationView>> {
    return this.queryBus.execute(new ListNotificationsQuery(actor, input));
  }

  @MessagePattern('notification.unreadCount')
  unreadCount(
    @CurrentActor() actor: GatewayActor,
  ): Promise<UnreadCountResult> {
    return this.queryBus.execute(new CountUnreadNotificationsQuery(actor));
  }

  @MessagePattern('notification.markRead')
  markRead(
    @Payload() input: NotificationIdInput,
    @CurrentActor() actor: GatewayActor,
  ): Promise<NotificationView> {
    return this.commandBus.execute(
      new MarkNotificationReadCommand(actor, input.id),
    );
  }

  @MessagePattern('notification.markAllRead')
  markAllRead(
    @CurrentActor() actor: GatewayActor,
  ): Promise<MarkAllReadResult> {
    return this.commandBus.execute(new MarkAllNotificationsReadCommand(actor));
  }

  @MessagePattern('notification.delete')
  delete(
    @Payload() input: NotificationIdInput,
    @CurrentActor() actor: GatewayActor,
  ): Promise<DeleteNotificationResult> {
    return this.commandBus.execute(
      new DeleteNotificationCommand(actor, input.id),
    );
  }

  @MessagePattern('notification.deleteAll')
  deleteAll(
    @CurrentActor() actor: GatewayActor,
  ): Promise<DeleteAllNotificationsResult> {
    return this.commandBus.execute(new DeleteAllNotificationsCommand(actor));
  }
}
