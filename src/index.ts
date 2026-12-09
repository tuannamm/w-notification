export {
  NotificationConfigError,
  TemplateRenderError,
  loadTemplatesFromFile,
  parseTemplates,
  renderTemplate,
  type RenderedTemplate,
  type TemplateDefinition,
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
  toNotificationView,
  type NotificationLink,
  type NotificationRealtimeEvent,
  type NotificationRecord,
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
