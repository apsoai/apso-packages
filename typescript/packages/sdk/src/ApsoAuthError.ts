/** Thrown when the service answers 401 or 403. */
export class ApsoAuthError extends Error {
  constructor(
    message: string,
    public readonly status: 401 | 403,
    /** Matches the `x-request-id` in the service's log. */
    public readonly requestId?: string,
  ) {
    super(message);
    this.name = 'ApsoAuthError';
  }
}
