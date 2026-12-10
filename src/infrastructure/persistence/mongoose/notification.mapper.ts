import { Notification } from '../../../domain/models/notification';
import type { NotificationPersistenceEntity } from './notification-persistence.entity';

export function toDomain(doc: NotificationPersistenceEntity): Notification {
  const { _id, ...state } = doc;
  return Notification.reconstitute({ ...state, id: _id });
}

export function toPersistence(
  notification: Notification,
): NotificationPersistenceEntity {
  const { id, ...state } = notification.snapshot();
  return { _id: id, ...state };
}
