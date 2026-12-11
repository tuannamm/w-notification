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

export interface TemplateDefinition {
  readonly key: string;
  readonly title: string;
  readonly body: string;
  readonly requiredParams: ReadonlySet<string>;
  readonly select?: Readonly<
    Record<string, { field: string; values: Readonly<Record<string, string>> }>
  >;
}

export type TemplateRegistry = ReadonlyMap<string, TemplateDefinition>;

export interface RenderedTemplate {
  readonly title: string;
  readonly body: string;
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
        entryKey !== 'select'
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

    registry.set(key, {
      key,
      title,
      body,
      requiredParams,
      ...(select ? { select } : {}),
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
    if (typeof rawValue === 'string') {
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
