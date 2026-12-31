// action-error.ts — a refusal of an action, with the HTTP status the API answers and a reason that is safe to show.
export class ActionError extends Error {
  readonly httpStatus: number;
  /** Seconds after which the same request may succeed. */
  readonly retryAfter?: number;

  constructor(httpStatus: number, reason: string, retryAfter?: number) {
    super(reason);
    this.name = "ActionError";
    this.httpStatus = httpStatus;
    this.retryAfter = retryAfter;
  }
}
