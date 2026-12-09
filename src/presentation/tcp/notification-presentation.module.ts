import { Module } from '@nestjs/common';
import { GatewayRpcModule } from '@lib-infrastructure/gateway-rpc/worker';
import { NotificationEventsController } from '../events/notification-events.controller';
import { NotificationRpcController } from './notification-rpc.controller';

@Module({
  imports: [GatewayRpcModule.forRoot()],
  controllers: [NotificationRpcController, NotificationEventsController],
})
export class NotificationPresentationModule {}
