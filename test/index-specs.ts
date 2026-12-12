import type { TestIndexSpec } from '@lib-infrastructure/jest-preset/test-infra';

/**
 * Indexes this service's suites rely on (unique, query-plan). The service creates none at runtime;
 * production gets them from w-index-generator, so tests create them in their own setup.
 */
export const NOTIFICATION_TEST_INDEXES: readonly TestIndexSpec[] = [
  {
    collection: 'notifications',
    keys: {
      userId: 1,
      createdAt: -1,
      _id: -1
    },
    options: {
      name: 'notification_user_created_at_desc'
    }
  },
  {
    collection: 'notifications',
    keys: {
      userId: 1,
      readAt: 1,
      createdAt: -1,
      _id: -1
    },
    options: {
      name: 'notification_user_read_at_created_at_desc'
    }
  },
  {
    collection: 'notifications',
    keys: {
      sourceEventId: 1,
      userId: 1
    },
    options: {
      name: 'notification_source_event_user_unique',
      unique: true
    }
  }
];
