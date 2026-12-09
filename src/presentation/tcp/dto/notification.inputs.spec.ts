import { GatewayInputError } from '@lib-infrastructure/gateway-rpc';
import { parseGatewayInput } from '@lib-infrastructure/gateway-rpc/worker';
import {
  ListNotificationsInput,
  NotificationIdInput,
} from './notification.inputs';

describe('Notification RPC input DTOs', () => {
  it('parses ListNotificationsInput defaults and boolean unread query strings', () => {
    const empty = parseGatewayInput(ListNotificationsInput, {
      requestId: 'r-1',
    });
    expect(empty.limit).toBe(20);
    expect(empty.order).toBe('desc');
    expect(empty.unread).toBeUndefined();

    const unreadTrue = parseGatewayInput(ListNotificationsInput, {
      requestId: 'r-2',
      unread: 'true',
      limit: '10',
    });
    expect(unreadTrue.unread).toBe(true);
    expect(unreadTrue.limit).toBe(10);

    const unreadFalse = parseGatewayInput(ListNotificationsInput, {
      requestId: 'r-3',
      unread: 'false',
    });
    expect(unreadFalse.unread).toBe(false);
  });

  it('rejects invalid unread value and ascending sort order', () => {
    expect(() =>
      parseGatewayInput(ListNotificationsInput, {
        requestId: 'r-4',
        unread: 'yes',
      }),
    ).toThrow(GatewayInputError);

    expect(() =>
      parseGatewayInput(ListNotificationsInput, {
        requestId: 'r-5',
        order: 'asc',
      }),
    ).toThrow(GatewayInputError);
  });

  it('validates NotificationIdInput as UUID v4', () => {
    const valid = parseGatewayInput(NotificationIdInput, {
      requestId: 'r-6',
      id: '11111111-1111-4111-8111-111111111111',
    });
    expect(valid.id).toBe('11111111-1111-4111-8111-111111111111');

    expect(() =>
      parseGatewayInput(NotificationIdInput, {
        requestId: 'r-7',
        id: 'not-a-uuid',
      }),
    ).toThrow(GatewayInputError);
  });
});
