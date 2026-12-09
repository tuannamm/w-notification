import { Controller } from '@nestjs/common';
import { CommandBus } from '@nestjs/cqrs';
import { Payload } from '@nestjs/microservices';
import {
  ConsumedAnyEvent,
  type ConsumedEnvelope,
} from '@lib-infrastructure/events';
import { ProcessNotificationEventCommand } from '../../application/commands/process-notification-event.command';

@Controller()
export class NotificationEventsController {
  constructor(private readonly commandBus: CommandBus) {}

  @ConsumedAnyEvent()
  async handle(
    @Payload() envelope: ConsumedEnvelope<Record<string, unknown>>,
  ): Promise<void> {
    await this.commandBus.execute(
      new ProcessNotificationEventCommand(envelope),
    );
  }
}
