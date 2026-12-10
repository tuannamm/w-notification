export class MaxRecipientsExceededError extends Error {
  readonly reason = 'max-recipients-exceeded' as const;

  constructor() {
    super('Notification recipient count exceeded configured limit');
    this.name = 'MaxRecipientsExceededError';
  }
}

export class PermissionExpansionTimeoutError extends Error {
  constructor() {
    super('Permission recipient expansion exceeded time budget');
    this.name = 'PermissionExpansionTimeoutError';
  }
}
