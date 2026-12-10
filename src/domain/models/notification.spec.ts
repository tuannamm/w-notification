import { Notification } from './notification';

it('preserves the first read timestamp and isolates its state', () => {
  const params = { name: 'first' };
  const notification = Notification.create({
    id: 'n',
    userId: 'u',
    template: 't',
    title: 'title',
    body: 'body',
    params,
    source: 's',
    sourceEventId: 'e',
    createdAt: new Date(0),
    readAt: null,
  });
  params.name = 'changed';
  expect(notification.markRead(new Date(1))).toBe(true);
  expect(notification.markRead(new Date(2))).toBe(false);
  expect(notification.snapshot().readAt).toEqual(new Date(1));
  expect(notification.snapshot().params.name).toBe('first');
  expect(notification.canDelete('u')).toBe(true);
  expect(notification.canDelete('other')).toBe(false);
});
