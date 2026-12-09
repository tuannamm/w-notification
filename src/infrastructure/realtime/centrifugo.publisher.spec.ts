import { NotificationConfigError } from '../../domain/templates/template-engine';
import { CentrifugoRealtimePublisher } from './centrifugo.publisher';

describe('CentrifugoRealtimePublisher', () => {
  const baseOptions = {
    apiUrl: 'http://localhost:8000',
    apiKey: 'super-secret-api-key',
    channelPrefix: '#',
    timeoutMs: 1000,
    maxRetries: 2,
    retryDelayMs: 10,
  };

  it('publishes single event to /api/publish with X-API-Key and #<userId>', async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: {} }),
    });
    const publisher = new CentrifugoRealtimePublisher(baseOptions, {
      fetch: fetcher as any,
      sleep: jest.fn().mockResolvedValue(undefined),
      logger: { warn: jest.fn() },
    });

    await publisher.publishToUser('u-42', { kind: 'deleted', id: 'n-1' });

    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0][0]).toBe('http://localhost:8000/api/publish');
    expect(fetcher.mock.calls[0][1].headers).toEqual({
      'content-type': 'application/json',
      'x-api-key': 'super-secret-api-key',
    });
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({
      channel: '#u-42',
      data: { kind: 'deleted', id: 'n-1' },
    });
  });

  it('uses /api/batch for multiple items and retries only failed transient replies', async () => {
    const fetcher = jest
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            replies: [
              { publish: { offset: 1 } },
              { error: { code: 100, message: 'internal transient error' } },
            ],
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () =>
          JSON.stringify({
            replies: [{ publish: { offset: 2 } }],
          }),
      });
    const sleep = jest.fn().mockResolvedValue(undefined);
    const warn = jest.fn();

    const publisher = new CentrifugoRealtimePublisher(
      { ...baseOptions, apiUrl: 'http://localhost:8000/api', channelPrefix: 'personal:#' },
      { fetch: fetcher as any, sleep, logger: { warn } },
    );

    await publisher.publishBatch([
      { userId: 'u-1', event: { kind: 'deleted', id: 'n-1' } },
      { userId: 'u-2', event: { kind: 'deleted', id: 'n-2' } },
    ]);

    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[0][0]).toBe('http://localhost:8000/api/batch');
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toEqual({
      commands: [
        {
          publish: {
            channel: 'personal:#u-2',
            data: { kind: 'deleted', id: 'n-2' },
          },
        },
      ],
    });
    expect(warn).not.toHaveBeenCalled();
  });

  it('retries 503 up to maxRetries, never throws, and logs only safe error summary without free text or secrets', async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 503,
      text: async () => 'sensitive backend body with secret-user-99',
    });
    const sleep = jest.fn().mockResolvedValue(undefined);
    const warn = jest.fn();

    const publisher = new CentrifugoRealtimePublisher(baseOptions, {
      fetch: fetcher as any,
      sleep,
      logger: { warn },
    });

    await expect(
      publisher.publishToUser('secret-user-99', {
        kind: 'read_all',
        readAt: '2026-12-09T10:00:00.000Z',
        updatedCount: 2,
      }),
    ).resolves.toBeUndefined();

    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);

    const logged = String(warn.mock.calls[0][0]);
    expect(logged).not.toContain('super-secret-api-key');
    expect(logged).not.toContain('secret-user-99');
    expect(logged).not.toContain('sensitive backend body');

    const parsed = JSON.parse(logged);
    expect(parsed).toMatchObject({
      event: 'centrifugo_publish_failed',
      kind: 'read_all',
      attempts: 3,
      error: {
        name: 'Error',
        code: 503,
        category: 'broker_unavailable',
      },
    });
    expect(typeof parsed.error.fingerprint).toBe('string');
  });

  it('does not retry permanent 401 unauthorized responses and never leaks message text', async () => {
    const fetcher = jest.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => 'bad api key details',
    });
    const warn = jest.fn();

    const publisher = new CentrifugoRealtimePublisher(baseOptions, {
      fetch: fetcher as any,
      sleep: jest.fn().mockResolvedValue(undefined),
      logger: { warn },
    });

    await publisher.publishToUser('u-1', { kind: 'deleted_all', deletedCount: 1 });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    const parsed = JSON.parse(String(warn.mock.calls[0][0]));
    expect(parsed.error.code).toBe(401);
    expect(String(warn.mock.calls[0][0])).not.toContain('bad api key details');
  });

  it('rejects invalid channel prefix at construction and skips invalid userIds before calling Centrifugo', async () => {
    expect(
      () =>
        new CentrifugoRealtimePublisher({
          ...baseOptions,
          channelPrefix: 'notifications:',
        }),
    ).toThrow(NotificationConfigError);

    const fetcher = jest.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ result: {} }),
    });
    const warn = jest.fn();
    const publisher = new CentrifugoRealtimePublisher(baseOptions, {
      fetch: fetcher as any,
      sleep: jest.fn().mockResolvedValue(undefined),
      logger: { warn },
    });

    expect(() => publisher.channelForUser('userA,userB')).toThrow();

    await publisher.publishToUser('userA,userB', { kind: 'deleted', id: 'n-1' });
    expect(fetcher).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).not.toContain('userA,userB');

    warn.mockClear();
    await publisher.publishBatch([
      { userId: 'userA,userB', event: { kind: 'deleted', id: 'n-bad' } },
      { userId: 'u-good', event: { kind: 'deleted', id: 'n-ok' } },
    ]);
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(JSON.parse(fetcher.mock.calls[0][1].body).channel).toBe('#u-good');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
      event: 'centrifugo_publish_skipped',
      kind: 'deleted',
      reason: 'invalid_user_id',
      skippedCount: 1,
    });
  });
});
