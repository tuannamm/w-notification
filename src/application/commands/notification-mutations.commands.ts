import { Inject, Logger } from '@nestjs/common';
import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { toSafeErrorSummary } from '@lib-infrastructure/core';
import type { GatewayActor } from '@lib-infrastructure/gateway-rpc';
import {
  NOTIFICATION_CLOCK,
  NOTIFICATION_REALTIME_PUBLISHER,
  NOTIFICATION_REPOSITORY,
} from '../../bootstrap/tokens';
import {
  toNotificationView,
  type NotificationRealtimeEvent,
  type NotificationView,
} from '../../domain/models/notification';
import { ApplicationError } from '../errors/application-error';
import type {
  ClockPort,
  NotificationRealtimePublisherPort,
  NotificationRepositoryPort,
} from '../ports/notification.ports';

export class MarkNotificationReadCommand {
  constructor(
    readonly actor: GatewayActor,
    readonly id: string,
  ) {}
}

export class MarkAllNotificationsReadCommand {
  constructor(readonly actor: GatewayActor) {}
}

export class DeleteNotificationCommand {
  constructor(
    readonly actor: GatewayActor,
    readonly id: string,
  ) {}
}

export class DeleteAllNotificationsCommand {
  constructor(readonly actor: GatewayActor) {}
}

export interface MarkAllReadResult {
  readonly updatedCount: number;
  readonly readAt: string;
}

export interface DeleteNotificationResult {
  readonly deleted: true;
}

export interface DeleteAllNotificationsResult {
  readonly deletedCount: number;
}

async function safePublish(
  logger: Logger,
  realtime: NotificationRealtimePublisherPort,
  userId: string,
  event: NotificationRealtimeEvent,
): Promise<void> {
  try {
    await realtime.publishToUser(userId, event);
  } catch (error) {
    logger.warn(
      JSON.stringify({
        event: 'realtime_publish_failed',
        kind: event.kind,
        error: toSafeErrorSummary(error),
      }),
    );
  }
}

@CommandHandler(MarkNotificationReadCommand)
export class MarkNotificationReadHandler
  implements ICommandHandler<MarkNotificationReadCommand, NotificationView>
{
  private readonly logger = new Logger(MarkNotificationReadHandler.name);

  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
    @Inject(NOTIFICATION_REALTIME_PUBLISHER)
    private readonly realtime: NotificationRealtimePublisherPort,
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: ClockPort,
  ) {}

  async execute(
    command: MarkNotificationReadCommand,
  ): Promise<NotificationView> {
    const result = await this.repository.markRead(
      command.actor.userId,
      command.id,
      this.clock.now(),
    );
    if (!result) {
      throw new ApplicationError(
        'NOTIFICATION_NOT_FOUND',
        'Notification not found',
      );
    }

    const view = toNotificationView(result.record);
    if (result.changed && view.readAt !== null) {
      await safePublish(this.logger, this.realtime, command.actor.userId, {
        kind: 'read',
        id: view.id,
        readAt: view.readAt,
      });
    }
    return view;
  }
}

@CommandHandler(MarkAllNotificationsReadCommand)
export class MarkAllNotificationsReadHandler
  implements ICommandHandler<MarkAllNotificationsReadCommand, MarkAllReadResult>
{
  private readonly logger = new Logger(MarkAllNotificationsReadHandler.name);

  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
    @Inject(NOTIFICATION_REALTIME_PUBLISHER)
    private readonly realtime: NotificationRealtimePublisherPort,
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: ClockPort,
  ) {}

  async execute(
    command: MarkAllNotificationsReadCommand,
  ): Promise<MarkAllReadResult> {
    const now = this.clock.now();
    const updatedCount = await this.repository.markAllRead(
      command.actor.userId,
      now,
    );
    const readAt = now.toISOString();
    await safePublish(this.logger, this.realtime, command.actor.userId, {
      kind: 'read_all',
      readAt,
      updatedCount,
    });
    return { updatedCount, readAt };
  }
}

@CommandHandler(DeleteNotificationCommand)
export class DeleteNotificationHandler
  implements
    ICommandHandler<DeleteNotificationCommand, DeleteNotificationResult>
{
  private readonly logger = new Logger(DeleteNotificationHandler.name);

  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
    @Inject(NOTIFICATION_REALTIME_PUBLISHER)
    private readonly realtime: NotificationRealtimePublisherPort,
  ) {}

  async execute(
    command: DeleteNotificationCommand,
  ): Promise<DeleteNotificationResult> {
    const deleted = await this.repository.deleteById(
      command.actor.userId,
      command.id,
    );
    if (!deleted) {
      throw new ApplicationError(
        'NOTIFICATION_NOT_FOUND',
        'Notification not found',
      );
    }
    await safePublish(this.logger, this.realtime, command.actor.userId, {
      kind: 'deleted',
      id: command.id,
    });
    return { deleted: true };
  }
}

@CommandHandler(DeleteAllNotificationsCommand)
export class DeleteAllNotificationsHandler
  implements
    ICommandHandler<DeleteAllNotificationsCommand, DeleteAllNotificationsResult>
{
  private readonly logger = new Logger(DeleteAllNotificationsHandler.name);

  constructor(
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
    @Inject(NOTIFICATION_REALTIME_PUBLISHER)
    private readonly realtime: NotificationRealtimePublisherPort,
  ) {}

  async execute(
    command: DeleteAllNotificationsCommand,
  ): Promise<DeleteAllNotificationsResult> {
    const deletedCount = await this.repository.deleteAll(command.actor.userId);
    await safePublish(this.logger, this.realtime, command.actor.userId, {
      kind: 'deleted_all',
      deletedCount,
    });
    return { deletedCount };
  }
}
