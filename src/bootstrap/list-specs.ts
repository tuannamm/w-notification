import { defineListSpec } from '@lib-infrastructure/pagination';

export const notificationListSpec = defineListSpec({
  name: 'notifications',
  sortable: {
    createdAt: { field: 'createdAt', type: 'date' },
  },
  defaultSort: { by: 'createdAt', order: 'desc' },
  limit: { default: 20, max: 100 },
  filters: ['unread'],
  indexedShapes: [[], ['unread']],
});
