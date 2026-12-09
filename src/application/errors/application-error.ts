export type ApplicationErrorCode =
  | 'VALIDATION_ERROR'
  | 'NOTIFICATION_NOT_FOUND'
  | 'DEPENDENCY_UNAVAILABLE';

export class ApplicationError extends Error {
  constructor(
    readonly code: ApplicationErrorCode,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'ApplicationError';
  }
}
