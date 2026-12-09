import {
  MaxRecipientsExceededError,
  PermissionExpansionTimeoutError,
  ServicePermissionRecipientsClient,
} from './permission-recipients.client';

describe('ServicePermissionRecipientsClient', () => {
  it('paginates until nextCursor is null and omits cursor on first page', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ userIds: ['u-1', 'u-2'], nextCursor: 'c-2' })
      .mockResolvedValueOnce({ userIds: ['u-3'], nextCursor: null });
    const warn = jest.fn();

    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
      },
      { rpc: { send, close: jest.fn() }, logger: { warn } },
    );

    const users = await client.listUserIdsByPermission('items:review');
    expect(users).toEqual(['u-1', 'u-2', 'u-3']);
    expect(send).toHaveBeenNthCalledWith(
      1,
      'authz-svc',
      'authz.listByPermission',
      { permission: 'items:review' },
    );
    expect(Object.hasOwn(send.mock.calls[0][2], 'cursor')).toBe(false);
    expect(send).toHaveBeenNthCalledWith(
      2,
      'authz-svc',
      'authz.listByPermission',
      { permission: 'items:review', cursor: 'c-2' },
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('skips invalid userIds returned by permission RPC and logs a safe warning without raw ids', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        userIds: ['userA,userB', 'u-valid-1', '', ' u-space ', 'ns:user'],
        nextCursor: null,
      });
    const warn = jest.fn();

    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
      },
      { rpc: { send, close: jest.fn() }, logger: { warn } },
    );

    const users = await client.listUserIdsByPermission('items:review');
    expect(users).toEqual(['u-valid-1']);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(logged).not.toContain('userA,userB');
    expect(logged).not.toContain('ns:user');
    expect(JSON.parse(logged)).toEqual({
      event: 'invalid_permission_recipient_skipped',
      reason: 'invalid_user_id',
      skippedCount: 4,
    });
  });

  it('aborts with PermissionExpansionTimeoutError when time budget is exhausted between or during RPC pages', async () => {
    let clock = 1000;
    const send = jest.fn().mockImplementation(async () => {
      clock += 600;
      return { userIds: ['u-1'], nextCursor: 'c-2' };
    });

    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
        timeoutMs: 500,
      },
      {
        rpc: { send, close: jest.fn() },
        logger: { warn: jest.fn() },
        now: () => clock,
      },
    );

    await expect(
      client.listUserIdsByPermission('items:review'),
    ).rejects.toBeInstanceOf(PermissionExpansionTimeoutError);
    expect(send).toHaveBeenCalledTimes(1);

    const hungSend = jest.fn(() => new Promise(() => {}));
    const hungClient = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
        timeoutMs: 30,
      },
      { rpc: { send: hungSend, close: jest.fn() }, logger: { warn: jest.fn() } },
    );

    await expect(
      hungClient.listUserIdsByPermission('items:review'),
    ).rejects.toBeInstanceOf(PermissionExpansionTimeoutError);
  });

  it('aborts pagination early with MaxRecipientsExceededError when recipient cap is exceeded', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ userIds: ['u-1', 'u-2', 'u-3', 'u-4'], nextCursor: 'c-2' })
      .mockResolvedValueOnce({ userIds: ['u-5'], nextCursor: null });

    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
        maxRecipients: 2,
      },
      { rpc: { send, close: jest.fn() }, logger: { warn: jest.fn() } },
    );

    await expect(
      client.listUserIdsByPermission('items:review'),
    ).rejects.toBeInstanceOf(MaxRecipientsExceededError);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('delivers returned users and logs one safe warning without userIds when includesUnassignedDefaultMembers is true', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({
        userIds: ['secret-user-1'],
        nextCursor: 'c-2',
        includesUnassignedDefaultMembers: true,
      })
      .mockResolvedValueOnce({
        userIds: ['secret-user-2'],
        nextCursor: null,
        includesUnassignedDefaultMembers: true,
      });
    const warn = jest.fn();

    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
      },
      { rpc: { send, close: jest.fn() }, logger: { warn } },
    );

    const users = await client.listUserIdsByPermission('items:review');
    expect(users).toEqual(['secret-user-1', 'secret-user-2']);
    expect(warn).toHaveBeenCalledTimes(1);
    const logged = String(warn.mock.calls[0][0]);
    expect(logged).not.toContain('secret-user-1');
    expect(logged).not.toContain('secret-user-2');
    expect(JSON.parse(logged)).toEqual({
      event: 'permission_recipients_incomplete',
      reason: 'unassigned_default_members_omitted',
    });
  });

  it('guards against duplicate cursors and malformed responses', async () => {
    const send = jest
      .fn()
      .mockResolvedValueOnce({ userIds: ['u-1'], nextCursor: 'loop' })
      .mockResolvedValueOnce({ userIds: ['u-2'], nextCursor: 'loop' });
    const client = new ServicePermissionRecipientsClient(
      {
        registryUrl: 'http://localhost:8500',
        serviceName: 'authz-svc',
        pattern: 'authz.listByPermission',
      },
      { rpc: { send, close: jest.fn() }, logger: { warn: jest.fn() } },
    );

    await expect(client.listUserIdsByPermission('items:review')).rejects.toThrow(
      /Duplicate cursor/,
    );
  });
});
