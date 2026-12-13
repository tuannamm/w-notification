import { readFileSync } from 'node:fs';

const TEMPLATE_KEY_RE = /^[a-zA-Z0-9._-]{1,100}$/;
const PARAM_NAME_RE = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const PLACEHOLDER_RE = /\{\{([a-zA-Z_][a-zA-Z0-9_]*)\}\}/g;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export class NotificationConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotificationConfigError';
  }
}

export type TemplateRenderErrorReason =
  'unknown-template' | 'missing-template-param' | 'invalid-template-param';

export class TemplateRenderError extends Error {
  constructor(
    readonly reason: TemplateRenderErrorReason,
    message: string,
  ) {
    super(message);
    this.name = 'TemplateRenderError';
  }
}

export type TemplateDateStyle =
  | 'dd/MM'
  | 'dd/MM/yyyy'
  | 'MM/dd'
  | 'MM/dd/yyyy'
  | 'monthDay'
  | 'short'
  | 'medium';

export interface TemplateDateFormat {
  readonly type: 'date';
  readonly style: TemplateDateStyle;
  readonly locale?: string;
}

export type TemplatePluralCategory =
  | 'zero'
  | 'one'
  | 'two'
  | 'few'
  | 'many'
  | 'other';

export interface TemplatePluralFormat {
  readonly type: 'plural';
  readonly locale?: string;
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

export type TemplateParamFormat = TemplateDateFormat | TemplatePluralFormat;

export interface TemplateDefinition {
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly requiredParams: ReadonlySet<string>;
  readonly select?: Readonly<
    Record<string, { field: string; values: Readonly<Record<string, string>> }>
  >;
  readonly format?: Readonly<Record<string, TemplateParamFormat>>;
}

export type TemplateRegistry = ReadonlyMap<string, TemplateDefinition>;

export interface RenderedTemplate {
  readonly title: string;
  readonly body: string;
}

const ALLOWED_DATE_STYLES = new Set<TemplateDateStyle>([
  'dd/MM',
  'dd/MM/yyyy',
  'MM/dd',
  'MM/dd/yyyy',
  'monthDay',
  'short',
  'medium',
]);
const ALLOWED_DATE_FORMAT_KEYS = new Set(['type', 'style', 'locale']);
const PLURAL_CATEGORIES: readonly TemplatePluralCategory[] = [
  'zero',
  'one',
  'two',
  'few',
  'many',
  'other',
];
const ALLOWED_PLURAL_FORMAT_KEYS = new Set([
  'type',
  'locale',
  ...PLURAL_CATEGORIES,
]);
const LOCALE_TAG_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z0-9]{2,8})*$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype ||
      Object.getPrototypeOf(value) === null)
  );
}

function validateFormatLocale(
  rawLocale: unknown,
  location: string,
): string | undefined {
  if (rawLocale === undefined) {
    return undefined;
  }
  if (typeof rawLocale !== 'string' || !LOCALE_TAG_RE.test(rawLocale)) {
    throw new NotificationConfigError(
      `${location} has invalid locale "${String(rawLocale)}"`,
    );
  }
  try {
    new Intl.DateTimeFormat(rawLocale);
    new Intl.PluralRules(rawLocale);
  } catch {
    throw new NotificationConfigError(
      `${location} has unsupported locale "${rawLocale}"`,
    );
  }
  return rawLocale;
}

function parseTemplateParamFormat(
  spec: unknown,
  location: string,
): TemplateParamFormat {
  if (!isPlainObject(spec)) {
    throw new NotificationConfigError(`${location} must be an object`);
  }

  if (spec.type === 'date') {
    for (const k of Object.keys(spec)) {
      if (!ALLOWED_DATE_FORMAT_KEYS.has(k)) {
        throw new NotificationConfigError(
          `${location} has unsupported property "${k}"`,
        );
      }
    }
    if (
      typeof spec.style !== 'string' ||
      !ALLOWED_DATE_STYLES.has(spec.style as TemplateDateStyle)
    ) {
      throw new NotificationConfigError(
        `${location} has invalid date style "${String(spec.style)}"`,
      );
    }
    const locale = validateFormatLocale(spec.locale, `${location}.locale`);
    return {
      type: 'date',
      style: spec.style as TemplateDateStyle,
      ...(locale !== undefined ? { locale } : {}),
    };
  }

  if (spec.type === 'plural') {
    for (const k of Object.keys(spec)) {
      if (!ALLOWED_PLURAL_FORMAT_KEYS.has(k)) {
        throw new NotificationConfigError(
          `${location} has unsupported property "${k}"`,
        );
      }
    }
    if (typeof spec.other !== 'string' || spec.other.trim().length === 0) {
      throw new NotificationConfigError(
        `${location} must define a non-empty string "other" form`,
      );
    }
    const locale = validateFormatLocale(spec.locale, `${location}.locale`);
    const forms: Partial<Record<TemplatePluralCategory, string>> = {};
    for (const category of PLURAL_CATEGORIES) {
      const form = spec[category];
      if (form === undefined) continue;
      if (typeof form !== 'string' || form.trim().length === 0) {
        throw new NotificationConfigError(
          `${location}.${category} must be a non-empty string`,
        );
      }
      const placeholders = new Set<string>();
      extractPlaceholders(form, `${location}.${category}`, placeholders);
      for (const placeholder of placeholders) {
        if (placeholder !== 'value') {
          throw new NotificationConfigError(
            `${location}.${category} may only reference "{{value}}" placeholder`,
          );
        }
      }
      forms[category] = form;
    }
    return {
      type: 'plural',
      ...(locale !== undefined ? { locale } : {}),
      ...forms,
      other: forms.other!,
    };
  }

  throw new NotificationConfigError(
    `${location} has unsupported format type "${String(spec.type)}"`,
  );
}

function parseIsoCalendarOrDateTime(raw: string): Date | null {
  const calendarMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (calendarMatch) {
    const year = Number(calendarMatch[1]);
    const month = Number(calendarMatch[2]);
    const day = Number(calendarMatch[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month - 1 &&
      date.getUTCDate() === day
    ) {
      return date;
    }
    return null;
  }

  if (/^\d{4}-\d{2}-\d{2}T/.test(raw)) {
    const date = new Date(raw);
    return Number.isNaN(date.getTime()) ? null : date;
  }

  return null;
}

function resolveEffectiveLocale(rawLocale?: string): string {
  const candidate = rawLocale?.trim().replaceAll('_', '-');
  return candidate && candidate.length > 0 ? candidate : 'en';
}

function formatWithLocaleFallback<T>(
  locale: string,
  formatter: (loc: string) => T,
): T {
  try {
    return formatter(locale);
  } catch {
    return formatter('en');
  }
}

function formatParamValue(
  paramName: string,
  rawValue: unknown,
  spec: TemplateParamFormat,
  runtimeLocale?: string,
): string {
  const effectiveLocale = resolveEffectiveLocale(spec.locale ?? runtimeLocale);

  if (spec.type === 'date') {
    if (typeof rawValue !== 'string') {
      throw new TemplateRenderError(
        'invalid-template-param',
        `Template parameter "${paramName}" must be a string date`,
      );
    }
    const parsed = parseIsoCalendarOrDateTime(rawValue);
    if (!parsed) {
      return rawValue;
    }

    const dd = String(parsed.getUTCDate()).padStart(2, '0');
    const mm = String(parsed.getUTCMonth() + 1).padStart(2, '0');
    const yyyy = String(parsed.getUTCFullYear()).padStart(4, '0');

    switch (spec.style) {
      case 'dd/MM':
        return `${dd}/${mm}`;
      case 'dd/MM/yyyy':
        return `${dd}/${mm}/${yyyy}`;
      case 'MM/dd':
        return `${mm}/${dd}`;
      case 'MM/dd/yyyy':
        return `${mm}/${dd}/${yyyy}`;
      case 'monthDay':
        return formatWithLocaleFallback(effectiveLocale, (loc) =>
          new Intl.DateTimeFormat(loc, {
            month: 'short',
            day: 'numeric',
            timeZone: 'UTC',
          }).format(parsed),
        );
      case 'short':
        return formatWithLocaleFallback(effectiveLocale, (loc) =>
          new Intl.DateTimeFormat(loc, {
            dateStyle: 'short',
            timeZone: 'UTC',
          }).format(parsed),
        );
      case 'medium':
        return formatWithLocaleFallback(effectiveLocale, (loc) =>
          new Intl.DateTimeFormat(loc, {
            dateStyle: 'medium',
            timeZone: 'UTC',
          }).format(parsed),
        );
    }
  }

  if (typeof rawValue !== 'number' || !Number.isFinite(rawValue)) {
    throw new TemplateRenderError(
      'invalid-template-param',
      `Template parameter "${paramName}" must be a finite number`,
    );
  }

  const category = formatWithLocaleFallback(effectiveLocale, (loc) =>
    new Intl.PluralRules(loc).select(rawValue),
  ) as TemplatePluralCategory;
  const pattern = spec[category] ?? spec.other;
  return pattern.replace(/\{\{value\}\}/g, () => String(rawValue));
}

function extractPlaceholders(
  text: string,
  location: string,
  target: Set<string>,
): void {
  let cursor = 0;
  while (cursor < text.length) {
    const openIdx = text.indexOf('{{', cursor);
    const closeIdx = text.indexOf('}}', cursor);

    if (closeIdx !== -1 && (openIdx === -1 || closeIdx < openIdx)) {
      throw new NotificationConfigError(
        `${location} contains unmatched closing "}}"`,
      );
    }
    if (openIdx === -1) {
      break;
    }

    const matchClose = text.indexOf('}}', openIdx + 2);
    if (matchClose === -1) {
      throw new NotificationConfigError(
        `${location} contains unclosed "{{" placeholder`,
      );
    }

    const nestedOpen = text.indexOf('{{', openIdx + 2);
    if (nestedOpen !== -1 && nestedOpen < matchClose) {
      throw new NotificationConfigError(
        `${location} contains nested "{{" inside placeholder`,
      );
    }

    const paramName = text.slice(openIdx + 2, matchClose);
    if (!PARAM_NAME_RE.test(paramName) || UNSAFE_KEYS.has(paramName)) {
      throw new NotificationConfigError(
        `${location} contains invalid placeholder "{{${paramName}}}"`,
      );
    }

    target.add(paramName);
    cursor = matchClose + 2;
  }
}

export function parseTemplates(raw: unknown): TemplateRegistry {
  if (!isPlainObject(raw)) {
    throw new NotificationConfigError(
      'Templates config must be a JSON object mapping template keys to { title, body }',
    );
  }

  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw new NotificationConfigError(
      'Templates config must define at least one template',
    );
  }

  const registry = new Map<string, TemplateDefinition>();

  for (const key of keys) {
    if (
      key !== key.trim() ||
      !TEMPLATE_KEY_RE.test(key) ||
      UNSAFE_KEYS.has(key)
    ) {
      throw new NotificationConfigError(`Invalid template key "${key}"`);
    }

    const entry = raw[key];
    if (!isPlainObject(entry)) {
      throw new NotificationConfigError(
        `Template "${key}" must be an object with title and body`,
      );
    }

    const entryKeys = Object.keys(entry);
    for (const entryKey of entryKeys) {
      if (
        entryKey !== 'title' &&
        entryKey !== 'body' &&
        entryKey !== 'select' &&
        entryKey !== 'format'
      ) {
        throw new NotificationConfigError(
          `Template "${key}" has unsupported property "${entryKey}"`,
        );
      }
    }

    const { title, body } = entry;
    if (typeof title !== 'string' || title.trim().length === 0) {
      throw new NotificationConfigError(
        `Template "${key}" must define a non-empty string title`,
      );
    }
    if (typeof body !== 'string' || body.trim().length === 0) {
      throw new NotificationConfigError(
        `Template "${key}" must define a non-empty string body`,
      );
    }

    const requiredParams = new Set<string>();
    extractPlaceholders(title, `Template "${key}".title`, requiredParams);
    extractPlaceholders(body, `Template "${key}".body`, requiredParams);

    let select:
      | Record<string, { field: string; values: Record<string, string> }>
      | undefined;
    if (entry.select !== undefined) {
      if (!isPlainObject(entry.select))
        throw new NotificationConfigError(
          `Template "${key}".select must be an object`,
        );
      select = Object.create(null) as Record<
        string,
        { field: string; values: Record<string, string> }
      >;
      for (const [param, spec] of Object.entries(entry.select)) {
        if (
          !requiredParams.has(param) ||
          !isPlainObject(spec) ||
          Object.keys(spec).some((k) => k !== 'field' && k !== 'values') ||
          typeof spec.field !== 'string' ||
          !/^data(?:\.[a-zA-Z_][a-zA-Z0-9_]*)+$/.test(spec.field) ||
          spec.field.split('.').some((part) => UNSAFE_KEYS.has(part)) ||
          !isPlainObject(spec.values) ||
          Object.keys(spec.values).length === 0 ||
          Object.entries(spec.values).some(
            ([k, v]) =>
              UNSAFE_KEYS.has(k) || !k || typeof v !== 'string' || !v.trim(),
          )
        )
          throw new NotificationConfigError(
            `Template "${key}" has invalid selector for "${param}"`,
          );
        select[param] = {
          field: spec.field,
          values: { ...spec.values } as Record<string, string>,
        };
      }
    }

    let format: Record<string, TemplateParamFormat> | undefined;
    if (entry.format !== undefined) {
      if (!isPlainObject(entry.format)) {
        throw new NotificationConfigError(
          `Template "${key}".format must be an object`,
        );
      }
      format = Object.create(null) as Record<string, TemplateParamFormat>;
      for (const [param, spec] of Object.entries(entry.format)) {
        if (!requiredParams.has(param) || UNSAFE_KEYS.has(param)) {
          throw new NotificationConfigError(
            `Template "${key}" has invalid format for "${param}"`,
          );
        }
        format[param] = parseTemplateParamFormat(
          spec,
          `Template "${key}".format.${param}`,
        );
      }
    }

    registry.set(key, {
      key,
      title,
      body,
      requiredParams,
      ...(select ? { select } : {}),
      ...(format ? { format } : {}),
    });
  }

  return registry;
}

export function loadTemplatesFromFile(filePath: string): TemplateRegistry {
  let content: string;
  try {
    content = readFileSync(filePath, 'utf8');
  } catch {
    throw new NotificationConfigError(
      `Unable to read templates file at "${filePath}"`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new NotificationConfigError(
      `Invalid JSON in templates file at "${filePath}"`,
    );
  }

  return parseTemplates(parsed);
}

export function loadLocalizedTemplatesFromFile(
  filePath: string,
  locales: readonly string[],
): ReadonlyMap<string, TemplateRegistry> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    throw new NotificationConfigError(
      `Unable to read localized templates file at "${filePath}"`,
    );
  }
  if (!isPlainObject(parsed))
    throw new NotificationConfigError(
      'Localized templates config must be an object',
    );
  return new Map(
    locales.map((locale) => [locale, parseTemplates(parsed[locale])]),
  );
}

export function renderTemplate(
  registry: TemplateRegistry,
  templateKey: string,
  params: Readonly<Record<string, unknown>>,
  event?: { readonly data: unknown },
  locale?: string,
): RenderedTemplate {
  const definition = registry.get(templateKey);
  if (!definition) {
    throw new TemplateRenderError(
      'unknown-template',
      `Unknown notification template "${templateKey}"`,
    );
  }

  const values = new Map<string, string>();
  for (const paramName of definition.requiredParams) {
    if (!Object.hasOwn(params, paramName)) {
      throw new TemplateRenderError(
        'missing-template-param',
        `Missing required template parameter "${paramName}"`,
      );
    }
    let rawValue = params[paramName];
    const selector = definition.select?.[paramName];
    if (selector && event) {
      let value: unknown = event.data;
      for (const segment of selector.field.split('.').slice(1)) {
        if (!isPlainObject(value) || !Object.hasOwn(value, segment)) {
          value = undefined;
          break;
        }
        value = value[segment];
      }
      if (typeof value === 'string' && Object.hasOwn(selector.values, value))
        rawValue = selector.values[value];
    }
    if (rawValue === undefined || rawValue === null) {
      throw new TemplateRenderError(
        'missing-template-param',
        `Missing required template parameter "${paramName}"`,
      );
    }
    const formatSpec = definition.format?.[paramName];
    if (formatSpec) {
      values.set(
        paramName,
        formatParamValue(paramName, rawValue, formatSpec, locale),
      );
    } else if (typeof rawValue === 'string') {
      values.set(paramName, rawValue);
    } else if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
      values.set(paramName, String(rawValue));
    } else {
      throw new TemplateRenderError(
        'invalid-template-param',
        `Template parameter "${paramName}" must be a string or finite number`,
      );
    }
  }

  const replace = (text: string): string =>
    text.replace(
      PLACEHOLDER_RE,
      (_match, key: string) => values.get(key) ?? '',
    );

  return {
    title: replace(definition.title),
    body: replace(definition.body),
  };
}
