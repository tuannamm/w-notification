import { DatabaseError } from '@lib-infrastructure/database';
import { ApplicationError } from '../../../application/errors/application-error';
import { mapNotificationError } from './notification-error.filter';

describe('mapNotificationError', () => {
  it('maps ApplicationError and DatabaseError to GatewayRpcError', () => {
    expect(
      mapNotificationError(
        new ApplicationError('NOTIFICATION_NOT_FOUND', 'Notification not found'),
      ),
    ).toEqual({
      statusCode: 404,
      code: 'NOTIFICATION_NOT_FOUND',
      message: 'Notification not found',
    });

    expect(
      mapNotificationError(
        new ApplicationError('VALIDATION_ERROR', 'Bad input', { fields: ['id'] }),
      ),
    ).toEqual({
      statusCode: 400,
      code: 'VALIDATION_ERROR',
      message: 'Bad input',
      details: { fields: ['id'] },
    });

    expect(mapNotificationError(new DatabaseError('DB down'))).toEqual({
      statusCode: 503,
      code: 'DEPENDENCY_UNAVAILABLE',
      message: 'DB down',
    });

    expect(mapNotificationError(new Error('unexpected'))).toBeUndefined();
  });
});
