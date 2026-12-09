import { readFileSync } from 'node:fs';
import type { EventActor } from '@lib-infrastructure/core';
import type { NotificationLink } from '../models/notification';
import { isValidUserId } from '../models/user-id';
import {
  NotificationConfigError,
  type TemplateRegistry,
} from '../templates/template-engine';

const EVENT_NAME_RE = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*$/;
const SEGMENT_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const UNSAFE_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_LINK_TYPE_LENGTH = 100;

const ALLOWED_RULE_KEYS = new Set([
  'event',
  'version',
  'when',
  'recipients',
  'excludeActor',
  'template',
  'params',
  'link',
]);
const ALLOWED_CONDITION_OPERATORS = new Set([
  'exists',
  'isEmpty',
  'equals',
  'notEquals',
]);
const ALLOWED_RECIPIENT_KEYS = new Set(['fromField', 'permission', 'when']);
const ALLOWED_LINK_KEYS = new Set(['type', 'id']);

export type RuleFieldErrorReason =
  | 'missing-rule-field'
  | 'invalid-rule-field'
  | 'invalid-recipient-field';

export class RuleFieldError extends Error {
  constructor(
    readonly reason: RuleFieldErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'RuleFieldError';
  }
}

export type PrimitiveConditionValue = string | number | boolean | null;

export type RuleCondition =
  | { readonly field: string; readonly exists: boolean }
  | { readonly field: string; readonly isEmpty: boolean }
  | { readonly field: string; readonly equals: PrimitiveConditionValue }
  | { readonly field: string; readonly notEquals: PrimitiveConditionValue };

export type RecipientRule =
  | { readonly fromField: string; readonly when?: readonly RuleCondition[] }
  | { readonly permission: string; readonly when?: readonly RuleCondition[] };

export interface RuleLinkSpec {
  readonly type: string;
  readonly typeIsPath: boolean;
  readonly id: string;
}

export interface NotificationRule {
  readonly event: string;
  readonly version: number;
  readonly when: readonly RuleCondition[];
  readonly recipients: readonly RecipientRule[];
  readonly excludeActor: boolean;
  readonly template: string;
  readonly params: Readonly<Record<string, string>>;
  readonly link?: RuleLinkSpec;
}

export interface RuleEvaluationEnvelope {
  readonly type: string;
  readonly action: string;
  readonly version: number;
  readonly actor: EventActor;
  readonly data: Record<string, unknown>;
}

export interface PathResolution {
  readonly found: boolean;
  readonly value: unknown;
}

export interface RuleExecutionPlan {
  readonly rule: NotificationRule;
  readonly params: Readonly<Record<string, string | number>>;
  readonly link?: NotificationLink;
  readonly explicitUserIds: readonly string[];
  readonly permissions: readonly string[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function isPrimitiveConditionValue(
  value: unknown,
): value is PrimitiveConditionValue {
  if (value === null) return true;
  if (typeof value === 'string' || typeof value === 'boolean') return true;
  return typeof value === 'number' && Number.isFinite(value);
}

export function isValidEnvelopePath(path: unknown): path is string {
  if (typeof path !== 'string' || path.length === 0 || path !== path.trim()) {
    return false;
  }
  if (path === 'type' || path === 'action') {
    return true;
  }
  const segments = path.split('.');
  if (segments.length < 2) {
    return false;
  }
  const [root, ...rest] = segments;
  if (root === 'actor') {
    if (rest.length !== 1) return false;
    return rest[0] === 'type' || rest[0] === 'id';
  }
  if (root === 'data') {
    return rest.every(
      (seg) => SEGMENT_RE.test(seg) && !UNSAFE_SEGMENTS.has(seg),
    );
  }
  return false;
}

function isEnvelopePathPrefix(value: string): boolean {
  return (
    value === 'type' ||
    value === 'action' ||
    value.startsWith('data.') ||
    value.startsWith('actor.')
  );
}

function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  location: string,
): void {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      throw new NotificationConfigError(
        `${location} has unsupported property "${key}"`,
      );
    }
  }
}

function parseCondition(raw: unknown, location: string): RuleCondition {
  if (!isPlainObject(raw)) {
    throw new NotificationConfigError(`${location} must be an object`);
  }

  const keys = Object.keys(raw);
  if (!Object.hasOwn(raw, 'field')) {
    throw new NotificationConfigError(`${location} is missing "field"`);
  }
  if (!isValidEnvelopePath(raw.field)) {
    throw new NotificationConfigError(
      `${location}.field has invalid envelope path "${String(raw.field)}"`,
    );
  }

  const operatorKeys = keys.filter((k) => k !== 'field');
  if (operatorKeys.length !== 1) {
    throw new NotificationConfigError(
      `${location} must specify exactly one operator (exists, isEmpty, equals, or notEquals)`,
    );
  }

  const op = operatorKeys[0];
  if (!ALLOWED_CONDITION_OPERATORS.has(op)) {
    throw new NotificationConfigError(
      `${location} has unsupported operator "${op}"`,
    );
  }

  const opValue = raw[op];
  if (op === 'exists' || op === 'isEmpty') {
    if (typeof opValue !== 'boolean') {
      throw new NotificationConfigError(`${location}.${op} must be a boolean`);
    }
    return op === 'exists'
      ? { field: raw.field, exists: opValue }
      : { field: raw.field, isEmpty: opValue };
  }

  if (!isPrimitiveConditionValue(opValue)) {
    throw new NotificationConfigError(
      `${location}.${op} must be a string, finite number, boolean, or null`,
    );
  }

  return op === 'equals'
    ? { field: raw.field, equals: opValue }
    : { field: raw.field, notEquals: opValue };
}

function parseWhenArray(
  raw: unknown,
  location: string,
): readonly RuleCondition[] {
  if (raw === undefined) {
    return [];
  }
  if (!Array.isArray(raw)) {
    throw new NotificationConfigError(`${location} must be an array`);
  }
  return raw.map((item, idx) => parseCondition(item, `${location}[${idx}]`));
}

function parseRecipientRule(raw: unknown, location: string): RecipientRule {
  if (!isPlainObject(raw)) {
    throw new NotificationConfigError(`${location} must be an object`);
  }
  assertAllowedKeys(raw, ALLOWED_RECIPIENT_KEYS, location);

  const hasFromField = Object.hasOwn(raw, 'fromField');
  const hasPermission = Object.hasOwn(raw, 'permission');

  if (hasFromField === hasPermission) {
    throw new NotificationConfigError(
      `${location} must specify exactly one of "fromField" or "permission"`,
    );
  }

  const when =
    raw.when !== undefined
      ? parseWhenArray(raw.when, `${location}.when`)
      : undefined;

  if (hasFromField) {
    if (!isValidEnvelopePath(raw.fromField)) {
      throw new NotificationConfigError(
        `${location}.fromField has invalid envelope path "${String(raw.fromField)}"`,
      );
    }
    return {
      fromField: raw.fromField,
      ...(when !== undefined ? { when } : {}),
    };
  }

  if (
    typeof raw.permission !== 'string' ||
    raw.permission.trim().length === 0 ||
    raw.permission !== raw.permission.trim()
  ) {
    throw new NotificationConfigError(
      `${location}.permission must be a non-empty trimmed string`,
    );
  }

  return {
    permission: raw.permission,
    ...(when !== undefined ? { when } : {}),
  };
}

function parseLinkSpec(raw: unknown, location: string): RuleLinkSpec {
  if (!isPlainObject(raw)) {
    throw new NotificationConfigError(`${location} must be an object`);
  }
  assertAllowedKeys(raw, ALLOWED_LINK_KEYS, location);

  if (
    typeof raw.type !== 'string' ||
    raw.type.trim().length === 0 ||
    raw.type !== raw.type.trim() ||
    raw.type.length > MAX_LINK_TYPE_LENGTH
  ) {
    throw new NotificationConfigError(
      `${location}.type must be a non-empty trimmed string (max ${MAX_LINK_TYPE_LENGTH} chars)`,
    );
  }

  let typeIsPath = false;
  if (isEnvelopePathPrefix(raw.type)) {
    if (!isValidEnvelopePath(raw.type)) {
      throw new NotificationConfigError(
        `${location}.type has invalid envelope path "${raw.type}"`,
      );
    }
    typeIsPath = true;
  }

  if (!isValidEnvelopePath(raw.id)) {
    throw new NotificationConfigError(
      `${location}.id has invalid envelope path "${String(raw.id)}"`,
    );
  }

  return {
    type: raw.type,
    typeIsPath,
    id: raw.id,
  };
}

export function parseRules(
  raw: unknown,
  templates: TemplateRegistry,
): readonly NotificationRule[] {
  if (!Array.isArray(raw)) {
    throw new NotificationConfigError('Rules config must be a JSON array');
  }

  return raw.map((entry, idx) => {
    const loc = `Rule[${idx}]`;
    if (!isPlainObject(entry)) {
      throw new NotificationConfigError(`${loc} must be an object`);
    }
    assertAllowedKeys(entry, ALLOWED_RULE_KEYS, loc);

    if (typeof entry.event !== 'string' || !EVENT_NAME_RE.test(entry.event)) {
      throw new NotificationConfigError(
        `${loc}.event must match "<type>.<action>" lowercase pattern`,
      );
    }

    if (
      typeof entry.version !== 'number' ||
      !Number.isSafeInteger(entry.version) ||
      entry.version < 1
    ) {
      throw new NotificationConfigError(
        `${loc}.version must be a positive integer`,
      );
    }

    const when = parseWhenArray(entry.when, `${loc}.when`);

    if (!Array.isArray(entry.recipients) || entry.recipients.length === 0) {
      throw new NotificationConfigError(
        `${loc}.recipients must be a non-empty array`,
      );
    }
    const recipients = entry.recipients.map((rec, rIdx) =>
      parseRecipientRule(rec, `${loc}.recipients[${rIdx}]`),
    );

    const excludeActor = entry.excludeActor ?? false;
    if (typeof excludeActor !== 'boolean') {
      throw new NotificationConfigError(`${loc}.excludeActor must be a boolean`);
    }

    if (typeof entry.template !== 'string' || !templates.has(entry.template)) {
      throw new NotificationConfigError(
        `${loc}.template references unknown template "${String(entry.template)}"`,
      );
    }

    if (!isPlainObject(entry.params)) {
      throw new NotificationConfigError(
        `${loc}.params must be an object mapping param names to envelope paths`,
      );
    }

    const params: Record<string, string> = {};
    for (const [paramKey, paramPath] of Object.entries(entry.params)) {
      if (!SEGMENT_RE.test(paramKey) || UNSAFE_SEGMENTS.has(paramKey)) {
        throw new NotificationConfigError(
          `${loc}.params has invalid parameter name "${paramKey}"`,
        );
      }
      if (!isValidEnvelopePath(paramPath)) {
        throw new NotificationConfigError(
          `${loc}.params.${paramKey} has invalid envelope path "${String(paramPath)}"`,
        );
      }
      params[paramKey] = paramPath;
    }

    const templateDef = templates.get(entry.template)!;
    for (const reqParam of templateDef.requiredParams) {
      if (!Object.hasOwn(params, reqParam)) {
        throw new NotificationConfigError(
          `${loc}.params is missing mapping for required template parameter "${reqParam}"`,
        );
      }
    }

    const link =
      entry.link !== undefined
        ? parseLinkSpec(entry.link, `${loc}.link`)
        : undefined;

    return {
      event: entry.event,
      version: entry.version,
      when,
      recipients,
      excludeActor,
      template: entry.template,
      params,
      ...(link !== undefined ? { link } : {}),
    };
  });
}

export function loadRulesFromFile(
  filePath: string,
  templates: TemplateRegistry,
): readonly NotificationRule[] {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    throw new NotificationConfigError(
      `Unable to read rules file at "${filePath}"`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NotificationConfigError(
      `Invalid JSON in rules file at "${filePath}"`,
    );
  }

  return parseRules(parsed, templates);
}

export function hasPermissionRules(rules: readonly NotificationRule[]): boolean {
  return rules.some((rule) =>
    rule.recipients.some((rec) => 'permission' in rec),
  );
}

export function resolveEnvelopePath(
  envelope: RuleEvaluationEnvelope,
  path: string,
): PathResolution {
  if (path === 'type') {
    return { found: true, value: envelope.type };
  }
  if (path === 'action') {
    return { found: true, value: envelope.action };
  }

  const segments = path.split('.');
  const [root, ...rest] = segments;

  let current: unknown;
  if (root === 'actor') {
    current = envelope.actor;
  } else if (root === 'data') {
    current = envelope.data;
  } else {
    return { found: false, value: undefined };
  }

  for (const segment of rest) {
    if (
      UNSAFE_SEGMENTS.has(segment) ||
      current === null ||
      typeof current !== 'object' ||
      Array.isArray(current) ||
      !Object.hasOwn(current, segment)
    ) {
      return { found: false, value: undefined };
    }
    current = (current as Record<string, unknown>)[segment];
  }

  if (current === undefined) {
    return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

function isValueEmpty(resolution: PathResolution): boolean {
  if (!resolution.found || resolution.value === null || resolution.value === undefined) {
    return true;
  }
  if (typeof resolution.value === 'string') {
    return resolution.value.trim().length === 0;
  }
  if (Array.isArray(resolution.value)) {
    return resolution.value.length === 0;
  }
  return false;
}

export function evaluateCondition(
  envelope: RuleEvaluationEnvelope,
  condition: RuleCondition,
): boolean {
  const res = resolveEnvelopePath(envelope, condition.field);
  if ('exists' in condition) {
    const exists = res.found && res.value !== undefined && res.value !== null;
    return condition.exists ? exists : !exists;
  }
  if ('isEmpty' in condition) {
    const empty = isValueEmpty(res);
    return condition.isEmpty ? empty : !empty;
  }
  if ('equals' in condition) {
    return res.found && res.value === condition.equals;
  }
  return !res.found || res.value !== condition.notEquals;
}

export function evaluateConditions(
  envelope: RuleEvaluationEnvelope,
  conditions: readonly RuleCondition[],
): boolean {
  return conditions.every((cond) => evaluateCondition(envelope, cond));
}

export function matchRules(
  rules: readonly NotificationRule[],
  envelope: RuleEvaluationEnvelope,
): readonly NotificationRule[] {
  const eventKey = `${envelope.type}.${envelope.action}`;
  return rules.filter(
    (rule) =>
      rule.event === eventKey &&
      rule.version === envelope.version &&
      evaluateConditions(envelope, rule.when),
  );
}

export function extractRuleExecutionPlan(
  rule: NotificationRule,
  envelope: RuleEvaluationEnvelope,
): RuleExecutionPlan {
  const params: Record<string, string | number> = {};
  for (const [paramName, path] of Object.entries(rule.params)) {
    const res = resolveEnvelopePath(envelope, path);
    if (!res.found || res.value === null || res.value === undefined) {
      throw new RuleFieldError(
        'missing-rule-field',
        `Missing required field "${path}" for param "${paramName}"`,
      );
    }
    if (typeof res.value === 'string') {
      params[paramName] = res.value;
    } else if (typeof res.value === 'number' && Number.isFinite(res.value)) {
      params[paramName] = res.value;
    } else {
      throw new RuleFieldError(
        'invalid-rule-field',
        `Field "${path}" for param "${paramName}" must be a string or finite number`,
      );
    }
  }

  let link: NotificationLink | undefined;
  if (rule.link !== undefined) {
    const idRes = resolveEnvelopePath(envelope, rule.link.id);
    if (!idRes.found || idRes.value === null || idRes.value === undefined) {
      throw new RuleFieldError(
        'missing-rule-field',
        `Missing required field "${rule.link.id}" for link.id`,
      );
    }
    if (typeof idRes.value !== 'string' || idRes.value.trim().length === 0) {
      throw new RuleFieldError(
        'invalid-rule-field',
        `Field "${rule.link.id}" for link.id must be a non-empty string`,
      );
    }

    let resolvedType = rule.link.type;
    if (rule.link.typeIsPath) {
      const typeRes = resolveEnvelopePath(envelope, rule.link.type);
      if (!typeRes.found || typeRes.value === null || typeRes.value === undefined) {
        throw new RuleFieldError(
          'missing-rule-field',
          `Missing required field "${rule.link.type}" for link.type`,
        );
      }
      if (
        typeof typeRes.value !== 'string' ||
        typeRes.value.trim().length === 0
      ) {
        throw new RuleFieldError(
          'invalid-rule-field',
          `Field "${rule.link.type}" for link.type must be a non-empty string`,
        );
      }
      resolvedType = typeRes.value.trim();
    }

    link = {
      type: resolvedType,
      id: idRes.value.trim(),
    };
  }

  const explicitUserIds: string[] = [];
  const permissions: string[] = [];

  for (const recipient of rule.recipients) {
    if (
      recipient.when !== undefined &&
      !evaluateConditions(envelope, recipient.when)
    ) {
      continue;
    }

    if ('permission' in recipient) {
      permissions.push(recipient.permission);
      continue;
    }

    const res = resolveEnvelopePath(envelope, recipient.fromField);
    if (!res.found || res.value === null || res.value === undefined) {
      throw new RuleFieldError(
        'missing-rule-field',
        `Missing required recipient field "${recipient.fromField}"`,
      );
    }

    if (typeof res.value === 'string') {
      if (!isValidUserId(res.value)) {
        throw new RuleFieldError(
          'invalid-recipient-field',
          `Recipient field "${recipient.fromField}" contains an invalid userId`,
        );
      }
      explicitUserIds.push(res.value);
    } else if (Array.isArray(res.value)) {
      for (const item of res.value) {
        if (!isValidUserId(item)) {
          throw new RuleFieldError(
            'invalid-recipient-field',
            `Recipient array "${recipient.fromField}" contains an invalid userId`,
          );
        }
        explicitUserIds.push(item);
      }
    } else {
      throw new RuleFieldError(
        'invalid-recipient-field',
        `Recipient field "${recipient.fromField}" must be a string or string array`,
      );
    }
  }

  return {
    rule,
    params,
    ...(link !== undefined ? { link } : {}),
    explicitUserIds,
    permissions,
  };
}
