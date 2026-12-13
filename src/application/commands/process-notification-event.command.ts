import { Inject, Logger, Optional } from '@nestjs/common';
import { CommandHandler, type ICommandHandler } from '@nestjs/cqrs';
import { toSafeErrorSummary } from '@lib-infrastructure/core';
import type { ConsumedEnvelope } from '@lib-infrastructure/events';
import { NonRetryableError } from '@lib-infrastructure/rabbitmq';
import {
  DEFAULT_MAX_RECIPIENTS,
  DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS,
  type NotificationConfig,
} from '../../bootstrap/config';
import {
  NOTIFICATION_CLOCK,
  NOTIFICATION_CONFIG,
  NOTIFICATION_ID_GENERATOR,
  NOTIFICATION_REALTIME_PUBLISHER,
  NOTIFICATION_REPOSITORY,
  NOTIFICATION_RULES,
  NOTIFICATION_TEMPLATES,
  NOTIFICATION_TRANSACTION_RUNNER,
} from '../../bootstrap/tokens';
import {
  toNotificationView,
  Notification,
} from '../../domain/models/notification';
import {
  RuleFieldError,
  extractRuleExecutionPlan,
  matchRules,
  type NotificationRule,
} from '../../domain/rules/rule-engine';
import {
  TemplateRenderError,
  renderTemplate,
  type TemplateRegistry,
} from '../../domain/templates/template-engine';
import { MaxRecipientsExceededError } from '../errors/max-recipients-exceeded.error';
import type {
  ClockPort,
  IdGeneratorPort,
  NotificationRealtimePublisherPort,
  NotificationRepositoryPort,
  TransactionRunnerPort,
} from '../ports/notification.ports';
import {
  RecipientExpander,
  RecipientExpansionError,
} from '../services/recipient-expander';

export class ProcessNotificationEventCommand {
  constructor(readonly envelope: ConsumedEnvelope<Record<string, unknown>>) {}
}

export interface ProcessNotificationEventResult {
  readonly createdCount: number;
}

@CommandHandler(ProcessNotificationEventCommand)
export class ProcessNotificationEventHandler implements ICommandHandler<
  ProcessNotificationEventCommand,
  ProcessNotificationEventResult
> {
  private readonly logger = new Logger(ProcessNotificationEventHandler.name);

  constructor(
    @Inject(NOTIFICATION_RULES)
    private readonly rules: readonly NotificationRule[],
    @Inject(NOTIFICATION_TEMPLATES)
    private readonly templates:
      TemplateRegistry | ReadonlyMap<string, TemplateRegistry>,
    private readonly recipientExpander: RecipientExpander,
    @Inject(NOTIFICATION_REPOSITORY)
    private readonly repository: NotificationRepositoryPort,
    @Inject(NOTIFICATION_REALTIME_PUBLISHER)
    private readonly realtime: NotificationRealtimePublisherPort,
    @Inject(NOTIFICATION_TRANSACTION_RUNNER)
    private readonly uow: TransactionRunnerPort,
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: ClockPort,
    @Inject(NOTIFICATION_ID_GENERATOR)
    private readonly ids: IdGeneratorPort,
    @Optional()
    @Inject(NOTIFICATION_CONFIG)
    private readonly config?: Pick<
      NotificationConfig,
      'permissionExpansionTimeoutMs' | 'maxRecipients'
    > &
      Partial<Pick<NotificationConfig, 'locales'>>,
  ) {}

  async execute(
    command: ProcessNotificationEventCommand,
  ): Promise<ProcessNotificationEventResult> {
    const { envelope } = command;
    const matched = matchRules(this.rules, envelope);
    if (matched.length === 0) {
      return { createdCount: 0 };
    }

    // Bound all permission-recipient RPC pagination to one shared deadline under MongoDB's
    // 60s transactionLifetimeLimitSeconds because @ConsumedAnyEvent() opens the inbox
    // transaction before calling this handler.
    const expansionTimeoutMs =
      this.config?.permissionExpansionTimeoutMs ??
      DEFAULT_PERMISSION_EXPANSION_TIMEOUT_MS;
    const maxRecipients = this.config?.maxRecipients ?? DEFAULT_MAX_RECIPIENTS;
    const deadlineMs = Date.now() + expansionTimeoutMs;

    const candidatesByUser = new Map<string, Notification>();
    const createdAt = this.clock.now();

    for (const rule of matched) {
      let plan: ReturnType<typeof extractRuleExecutionPlan>;
      let rendered;
      let content: Record<string, { title: string; body: string }> | undefined;
      let recipientUserIds: readonly string[];
      try {
        plan = extractRuleExecutionPlan(rule, envelope);
        const locales = this.config?.locales ?? [];
        if (locales.length) {
          const registries = this.templates as ReadonlyMap<
            string,
            TemplateRegistry
          >;
          content = Object.fromEntries(
            locales.map((locale) => [
              locale,
              renderTemplate(
                registries.get(locale)!,
                rule.template,
                plan.params,
                envelope,
                locale,
              ),
            ]),
          );
          rendered = content[locales[0]];
        } else
          rendered = renderTemplate(
            this.templates as TemplateRegistry,
            rule.template,
            plan.params,
            envelope,
          );
        recipientUserIds = await this.recipientExpander.expand({
          explicitUserIds: plan.explicitUserIds,
          permissions: plan.permissions,
          excludeActor: rule.excludeActor,
          actor: envelope.actor,
          deadlineMs,
          maxRecipients,
        });
      } catch (error) {
        if (
          error instanceof RuleFieldError ||
          error instanceof TemplateRenderError ||
          error instanceof RecipientExpansionError ||
          error instanceof MaxRecipientsExceededError
        ) {
          throw new NonRetryableError(error.reason);
        }
        // Retryable errors (e.g. PermissionExpansionTimeoutError or RPC outage) bubble up to
        // abort the inbox transaction and enter RabbitMQ retry tiers.
        throw error;
      }

      for (const userId of recipientUserIds) {
        if (candidatesByUser.has(userId)) {
          continue;
        }
        if (candidatesByUser.size >= maxRecipients) {
          throw new NonRetryableError('max-recipients-exceeded');
        }
        candidatesByUser.set(
          userId,
          Notification.create({
            id: this.ids.next(),
            userId,
            template: rule.template,
            title: rendered.title,
            body: rendered.body,
            ...(content ? { content } : {}),
            params: { ...plan.params },
            ...(plan.link !== undefined ? { link: plan.link } : {}),
            source: envelope.source,
            sourceEventId: envelope.id,
            createdAt,
            readAt: null,
          }),
        );
      }
    }

    if (candidatesByUser.size === 0) {
      return { createdCount: 0 };
    }

    const txRunner: TransactionRunnerPort = this.uow;
    return txRunner.run(async () => {
      const candidateUserIds = [...candidatesByUser.keys()];
      const existingUserIds =
        await this.repository.findExistingUserIdsBySourceEvent(
          envelope.id,
          candidateUserIds,
        );

      const recordsToInsert: Notification[] = [];
      for (const [userId, record] of candidatesByUser.entries()) {
        if (!existingUserIds.has(userId)) {
          recordsToInsert.push(record);
        }
      }

      if (recordsToInsert.length === 0) {
        return { createdCount: 0 };
      }

      await this.repository.insertMany(recordsToInsert);

      const publishItems = recordsToInsert.map((record) => ({
        userId: record.userId,
        event: {
          kind: 'created' as const,
          notification: toNotificationView(record),
        },
      }));

      txRunner.afterCommit(async () => {
        try {
          await this.realtime.publishBatch(publishItems);
        } catch (error) {
          this.logger.warn(
            JSON.stringify({
              event: 'realtime_publish_failed',
              kind: 'created',
              error: toSafeErrorSummary(error),
            }),
          );
        }
      });

      return { createdCount: recordsToInsert.length };
    });
  }
}
