import { randomUUID } from 'node:crypto';
import { Module, type DynamicModule } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { CqrsModule } from '@nestjs/cqrs';
import { HealthModule } from '@lib-infrastructure/core';
import {
  DatabaseModule,
  UnitOfWork,
  createDatabaseIndicator,
  getDatabaseConnectionToken,
  type DatabaseConnection,
} from '@lib-infrastructure/database';
import { EventConsumeModule } from '@lib-infrastructure/events';
import { RabbitMQModule, RabbitMQService } from '@lib-infrastructure/rabbitmq';
import { ServiceDiscoveryModule } from '@org/service-discovery-client';
import {
  DeleteAllNotificationsHandler,
  DeleteNotificationHandler,
  MarkAllNotificationsReadHandler,
  MarkNotificationReadHandler,
} from './application/commands/notification-mutations.commands';
import { ProcessNotificationEventHandler } from './application/commands/process-notification-event.command';
import {
  CountUnreadNotificationsHandler,
  ListNotificationsHandler,
} from './application/queries/notification.queries';
import { RecipientExpander } from './application/services/recipient-expander';
import {
  resolveNotificationConfig,
  type NotificationConfig,
} from './bootstrap/config';
import {
  NOTIFICATION_CLOCK,
  NOTIFICATION_CONFIG,
  NOTIFICATION_ID_GENERATOR,
  NOTIFICATION_REALTIME_PUBLISHER,
  NOTIFICATION_REPOSITORY,
  NOTIFICATION_RULES,
  NOTIFICATION_TEMPLATES,
  NOTIFICATION_TRANSACTION_RUNNER,
  PERMISSION_RECIPIENTS_CLIENT,
} from './bootstrap/tokens';
import {
  hasPermissionRules,
  loadRulesFromFile,
} from './domain/rules/rule-engine';
import {
  NotificationConfigError,
  loadTemplatesFromFile,
  loadLocalizedTemplatesFromFile,
} from './domain/templates/template-engine';
import { NotificationStorage } from './infrastructure/persistence/mongoose/notification-persistence.entity';
import { MongoNotificationRepository } from './infrastructure/persistence/mongoose/notification.repository';
import { CentrifugoRealtimePublisher } from './infrastructure/realtime/centrifugo.publisher';
import { ServicePermissionRecipientsClient } from './infrastructure/rpc/permission-recipients.client';
import { NotificationPresentationModule } from './presentation/tcp/notification-presentation.module';

export interface AppModuleOptions {
  readonly env?: Record<string, string | undefined>;
}

@Module({})
export class AppModule {
  static async forRoot(options: AppModuleOptions = {}): Promise<DynamicModule> {
    // Loads .env into process.env, so it must run before the config is validated.
    const configModule = await ConfigModule.forRoot({
      isGlobal: true,
      cache: true,
    });
    const env = options.env ?? process.env;
    const cfg = resolveNotificationConfig(env);
    const localized = cfg.locales.length
      ? loadLocalizedTemplatesFromFile(cfg.templatesPath, cfg.locales)
      : undefined;
    const templates = localized
      ? localized.get(cfg.locales[0])!
      : loadTemplatesFromFile(cfg.templatesPath);
    const rules = loadRulesFromFile(cfg.rulesPath, templates);
    if (localized)
      for (const registry of localized.values())
        loadRulesFromFile(cfg.rulesPath, registry);

    if (hasPermissionRules(rules) && !cfg.authorizationService) {
      throw new NotificationConfigError(
        'AUTHORIZATION_SERVICE is required when notification rules reference permissions',
      );
    }

    const rabbitMQ = RabbitMQModule.forRootAsync({
      imports: [ConfigModule],
      inject: [ConfigService],
      useFactory: () => ({
        queue: cfg.rabbitmqQueue,
        exchange: cfg.rabbitmqExchange,
      }),
    });

    return {
      module: AppModule,
      imports: [
        CqrsModule.forRoot(),
        configModule,
        DatabaseModule,
        DatabaseModule.forFeature([
          {
            repository: NotificationStorage,
            collection: cfg.notificationCollection,
          },
        ]),
        rabbitMQ,
        EventConsumeModule.forRoot(),
        ServiceDiscoveryModule.forRoot(),
        NotificationPresentationModule,
        HealthModule.forRootAsync({
          imports: [DatabaseModule, rabbitMQ],
          inject: [getDatabaseConnectionToken(), RabbitMQService],
          useFactory: (
            connection: DatabaseConnection,
            rabbit: RabbitMQService,
          ) => ({
            indicators: [
              createDatabaseIndicator(connection),
              {
                name: 'rabbitmq',
                probes: ['ready'],
                check: async () => ({ status: rabbit.isReady ? 'up' : 'down' }),
              },
            ],
          }),
        }),
      ],
      providers: [
        { provide: NOTIFICATION_TRANSACTION_RUNNER, useExisting: UnitOfWork },
        {
          provide: NOTIFICATION_CONFIG,
          useValue: cfg,
        },
        {
          provide: NOTIFICATION_TEMPLATES,
          useValue: localized ?? templates,
        },
        {
          provide: NOTIFICATION_RULES,
          useValue: rules,
        },
        {
          provide: NOTIFICATION_REPOSITORY,
          inject: [NotificationStorage, UnitOfWork],
          useFactory: async (storage: NotificationStorage, uow: UnitOfWork) => {
            await storage.onModuleInit();
            await storage.ensureIndexes();
            return new MongoNotificationRepository(storage, uow);
          },
        },
        {
          provide: PERMISSION_RECIPIENTS_CLIENT,
          inject: [NOTIFICATION_CONFIG],
          useFactory: (config: NotificationConfig) =>
            config.authorizationService
              ? new ServicePermissionRecipientsClient({
                  registryUrl: config.registryUrl,
                  serviceName: config.authorizationService,
                  pattern: config.permissionListPattern,
                  timeoutMs: config.permissionExpansionTimeoutMs,
                  maxRecipients: config.maxRecipients,
                })
              : undefined,
        },
        {
          provide: NOTIFICATION_REALTIME_PUBLISHER,
          inject: [NOTIFICATION_CONFIG],
          useFactory: (config: NotificationConfig) =>
            new CentrifugoRealtimePublisher({
              apiUrl: config.centrifugoApiUrl,
              apiKey: config.centrifugoApiKey,
              channelPrefix: config.centrifugoChannelPrefix,
              timeoutMs: config.centrifugoTimeoutMs,
              maxRetries: config.centrifugoMaxRetries,
              retryDelayMs: config.centrifugoRetryDelayMs,
            }),
        },
        {
          provide: NOTIFICATION_CLOCK,
          useValue: { now: () => new Date() },
        },
        {
          provide: NOTIFICATION_ID_GENERATOR,
          useValue: { next: () => randomUUID() },
        },
        RecipientExpander,
        ProcessNotificationEventHandler,
        MarkNotificationReadHandler,
        MarkAllNotificationsReadHandler,
        DeleteNotificationHandler,
        DeleteAllNotificationsHandler,
        ListNotificationsHandler,
        CountUnreadNotificationsHandler,
      ],
    };
  }
}
