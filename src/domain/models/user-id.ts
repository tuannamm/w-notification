export const MAX_USER_ID_LENGTH = 128;

export const SAFE_USER_ID_RE = /^[A-Za-z0-9._@-]{1,128}$/;

export const CENTRIFUGO_CHANNEL_PREFIX_RE = /^(?:[a-zA-Z0-9_-]+:)?#$/;

/**
 * Validates that a user id contains only safe identifier characters and cannot
 * inject Centrifugo user-limited channel delimiters (`,`, `#`, `:`) or whitespace/control chars.
 */
export function isValidUserId(value: unknown): value is string {
  return typeof value === 'string' && SAFE_USER_ID_RE.test(value);
}

/**
 * Validates that the Centrifugo channel prefix ends with `#` (with optional `namespace:`)
 * so Centrifugo user-limited channel isolation (`#<userId>`) cannot be bypassed.
 */
export function isValidCentrifugoChannelPrefix(value: unknown): value is string {
  return typeof value === 'string' && CENTRIFUGO_CHANNEL_PREFIX_RE.test(value);
}
