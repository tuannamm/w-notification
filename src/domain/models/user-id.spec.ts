import {
  CENTRIFUGO_CHANNEL_PREFIX_RE,
  MAX_USER_ID_LENGTH,
  isValidCentrifugoChannelPrefix,
  isValidUserId,
} from './user-id';

describe('user-id and channel prefix validation', () => {
  it('accepts safe user identifiers up to 128 characters', () => {
    expect(isValidUserId('u-123')).toBe(true);
    expect(isValidUserId('550e8400-e29b-41d4-a716-446655440000')).toBe(true);
    expect(isValidUserId('user.name_01@example.com')).toBe(true);
    expect(isValidUserId('a'.repeat(MAX_USER_ID_LENGTH))).toBe(true);
  });

  it.each([
    ['empty string', ''],
    ['too long (129 chars)', 'a'.repeat(MAX_USER_ID_LENGTH + 1)],
    ['comma channel injection', 'userA,userB'],
    ['hash injection', 'userA#userB'],
    ['colon injection', 'ns:userA'],
    ['wildcard', 'user*'],
    ['dollar sign', 'user$'],
    ['leading space', ' u-1'],
    ['trailing space', 'u-1 '],
    ['newline control char', 'u-1\nu-2'],
    ['null byte control char', 'u-1\x00'],
    ['slash', 'u/1'],
    ['non-string', 123],
  ])('rejects invalid userId (%s)', (_label, candidate) => {
    expect(isValidUserId(candidate)).toBe(false);
  });

  it('validates Centrifugo personal channel prefixes against /^(?:[a-zA-Z0-9_-]+:)?#$/', () => {
    expect(CENTRIFUGO_CHANNEL_PREFIX_RE.test('#')).toBe(true);
    expect(isValidCentrifugoChannelPrefix('#')).toBe(true);
    expect(isValidCentrifugoChannelPrefix('personal:#')).toBe(true);
    expect(isValidCentrifugoChannelPrefix('app_1-notif:#')).toBe(true);

    expect(isValidCentrifugoChannelPrefix('')).toBe(false);
    expect(isValidCentrifugoChannelPrefix('notifications:')).toBe(false);
    expect(isValidCentrifugoChannelPrefix('personal:')).toBe(false);
    expect(isValidCentrifugoChannelPrefix('#extra')).toBe(false);
    expect(isValidCentrifugoChannelPrefix('a:b:#')).toBe(false);
    expect(isValidCentrifugoChannelPrefix('personal: #')).toBe(false);
  });
});
