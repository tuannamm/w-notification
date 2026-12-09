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
  | 'unknown-template'
  | 'missing-template-param'
  | 'invalid-template-param';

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
      if (entryKey !== 'title' && entryKey !== 'body') {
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

    registry.set(key, {
      key,
      title,
      body,
      requiredParams,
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

export function renderTemplate(
  registry: TemplateRegistry,
  templateKey: string,
  params: Readonly<Record<string, unknown>>,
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
    const rawValue = params[paramName];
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
    text.replace(PLACEHOLDER_RE, (_match, key: string) => values.get(key) ?? '');

  return {
    title: replace(definition.title),
    body: replace(definition.body),
  };
}
