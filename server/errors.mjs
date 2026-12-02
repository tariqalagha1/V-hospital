/** Shared HTTP error type. Kept in its own module so auth/mfa/orders can all import it
 *  without a circular dependency on each other. */

export class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}
