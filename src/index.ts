export {
  NotificationConfigError,
  TemplateRenderError,
  loadTemplatesFromFile,
  parseTemplates,
  renderTemplate,
  type RenderedTemplate,
  type TemplateDateFormat,
  type TemplateDateStyle,
  type TemplateDefinition,
  type TemplateParamFormat,
  type TemplatePluralCategory,
  type TemplatePluralFormat,
  type TemplateRegistry,
  type TemplateRenderErrorReason,
} from './domain/templates/template-engine';

export {
  RuleFieldError,
  evaluateCondition,
  evaluateConditions,
  extractRuleExecutionPlan,
  hasPermissionRules,
  isValidEnvelopePath,
  loadRulesFromFile,
  matchRules,
  parseRules,
  resolveEnvelopePath,
  type NotificationRule,
  type PathResolution,
  type PrimitiveConditionValue,
  type RecipientRule,
  type RuleCondition,
  type RuleEvaluationEnvelope,
  type RuleExecutionPlan,
  type RuleFieldErrorReason,
  type RuleLinkSpec,
} from './domain/rules/rule-engine';

export {
  RecipientExpander,
  type ExpandRecipientsInput,
} from './application/services/recipient-expander';

export {
  type NotificationLink,
  type NotificationRealtimeEvent,
  Notification,
  type NotificationState,
  type NotificationView,
} from './domain/models/notification';

export {
  MAX_USER_ID_LENGTH,
  SAFE_USER_ID_RE,
  CENTRIFUGO_CHANNEL_PREFIX_RE,
  isValidUserId,
  isValidCentrifugoChannelPrefix,
} from './domain/models/user-id';

export {
  resolveNotificationConfig,
  type NotificationConfig,
} from './bootstrap/config';

export type { NotificationPersistenceEntity as NotificationRecord } from './infrastructure/persistence/mongoose/notification-persistence.entity';

import {
  Notification,
  toNotificationView as toView,
  type NotificationView,
} from './domain/models/notification';
import { toDomain } from './infrastructure/persistence/mongoose/notification.mapper';
import type { NotificationPersistenceEntity } from './infrastructure/persistence/mongoose/notification-persistence.entity';

export function toNotificationView(
  record: Notification | NotificationPersistenceEntity,
): NotificationView {
  return toView(record instanceof Notification ? record : toDomain(record));
}
