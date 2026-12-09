import { PermissionExpansionTimeoutError } from '../../infrastructure/rpc/permission-recipients.client';
import {
  RecipientExpander,
  RecipientExpansionError,
} from './recipient-expander';

describe('RecipientExpander', () => {
  it('combines explicit userIds and permission recipients, deduplicates preserving order, and excludes user actor', async () => {
    const listUserIdsByPermission = jest
      .fn()
      .mockResolvedValue(['u-2', 'u-actor', 'u-3']);
    const expander = new RecipientExpander({ listUserIdsByPermission });

    const result = await expander.expand({
      explicitUserIds: ['u-1', 'u-2', 'u-1'],
      permissions: ['items:review', 'items:review'],
      excludeActor: true,
      actor: { type: 'user', id: 'u-actor' },
    });

    expect(listUserIdsByPermission).toHaveBeenCalledTimes(1);
    expect(listUserIdsByPermission).toHaveBeenCalledWith(
      'items:review',
      expect.objectContaining({ maxRecipients: 5000 }),
    );
    expect(result).toEqual(['u-1', 'u-2', 'u-3']);
  });

  it('trims actor.id before excluding and rejects invalid actor.id when excludeActor is true', async () => {
    const expander = new RecipientExpander();

    const result = await expander.expand({
      explicitUserIds: ['u-actor', 'u-2'],
      permissions: [],
      excludeActor: true,
      actor: { type: 'user', id: '  u-actor  ' },
    });
    expect(result).toEqual(['u-2']);

    await expect(
      expander.expand({
        explicitUserIds: ['u-1'],
        permissions: [],
        excludeActor: true,
        actor: { type: 'user', id: 'userA,userB' },
      }),
    ).rejects.toMatchObject({
      name: 'RecipientExpansionError',
      reason: 'invalid-actor-id',
    });
  });

  it('rejects invalid explicit userIds including channel injection and whitespace', async () => {
    const expander = new RecipientExpander();

    for (const badId of ['userA,userB', ' u-1 ', 'a#b', 'ns:u', '']) {
      await expect(
        expander.expand({
          explicitUserIds: [badId],
          permissions: [],
          excludeActor: true,
          actor: { type: 'user', id: 'u-actor' },
        }),
      ).rejects.toBeInstanceOf(RecipientExpansionError);
    }
  });

  it('skips invalid userIds returned by permission RPC and logs a safe warning without raw ids', async () => {
    const warn = jest.fn();
    const expander = new RecipientExpander(
      {
        listUserIdsByPermission: jest
          .fn()
          .mockResolvedValue(['userA,userB', 'u-valid-1', 'bad:id', 'u-valid-2']),
      },
      undefined,
      { logger: { warn } },
    );

    const result = await expander.expand({
      explicitUserIds: [],
      permissions: ['items:review'],
      excludeActor: true,
      actor: { type: 'user', id: 'u-actor' },
    });

    expect(result).toEqual(['u-valid-1', 'u-valid-2']);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(logged).not.toContain('userA,userB');
    expect(logged).not.toContain('bad:id');
    expect(JSON.parse(logged)).toEqual({
      event: 'invalid_permission_recipient_skipped',
      reason: 'invalid_user_id',
      skippedCount: 2,
    });
  });

  it('enforces maxRecipients cap and throws RecipientExpansionError when exceeded', async () => {
    const expander = new RecipientExpander(
      {
        listUserIdsByPermission: jest
          .fn()
          .mockResolvedValue(['u-actor', 'u-1', 'u-2', 'u-3']),
      },
      { permissionExpansionTimeoutMs: 20_000, maxRecipients: 3 },
    );

    await expect(
      expander.expand({
        explicitUserIds: [],
        permissions: ['items:review'],
        excludeActor: true,
        actor: { type: 'user', id: 'u-actor' },
      }),
    ).resolves.toEqual(['u-1', 'u-2', 'u-3']);

    await expect(
      expander.expand({
        explicitUserIds: ['u-0'],
        permissions: ['items:review'],
        excludeActor: true,
        actor: { type: 'user', id: 'u-actor' },
      }),
    ).rejects.toMatchObject({
      name: 'RecipientExpansionError',
      reason: 'max-recipients-exceeded',
    });
  });

  it('throws retryable PermissionExpansionTimeoutError when deadline has expired before RPC', async () => {
    const now = jest.fn().mockReturnValue(10_000);
    const expander = new RecipientExpander(
      { listUserIdsByPermission: jest.fn() },
      { permissionExpansionTimeoutMs: 5_000, maxRecipients: 50 },
      { now },
    );

    await expect(
      expander.expand({
        explicitUserIds: [],
        permissions: ['items:review'],
        excludeActor: true,
        actor: { type: 'user', id: 'u-actor' },
        deadlineMs: 9_999,
      }),
    ).rejects.toBeInstanceOf(PermissionExpansionTimeoutError);
  });

  it('does not exclude system actor even if id matches a recipient', async () => {
    const expander = new RecipientExpander();

    const result = await expander.expand({
      explicitUserIds: ['svc-worker', 'u-1'],
      permissions: [],
      excludeActor: true,
      actor: { type: 'system', id: 'svc-worker' },
    });

    expect(result).toEqual(['svc-worker', 'u-1']);
  });

  it('retains actor when excludeActor is false', async () => {
    const expander = new RecipientExpander();

    const result = await expander.expand({
      explicitUserIds: ['u-actor', 'u-2'],
      permissions: [],
      excludeActor: false,
      actor: { type: 'user', id: 'u-actor' },
    });

    expect(result).toEqual(['u-actor', 'u-2']);
  });

  it('propagates permission RPC errors so caller can retry', async () => {
    const expander = new RecipientExpander({
      listUserIdsByPermission: jest
        .fn()
        .mockRejectedValue(new Error('transient timeout')),
    });

    await expect(
      expander.expand({
        explicitUserIds: [],
        permissions: ['items:review'],
        excludeActor: true,
        actor: { type: 'user', id: 'u-1' },
      }),
    ).rejects.toThrow('transient timeout');
  });
});
