export class HttpError extends Error {
  status: number;
  code?: string;
  details?: unknown;

  constructor(status: number, message: string, code?: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new HttpError(400, message, "BAD_REQUEST", details);
export const unauthorized = (message = "Unauthorized") =>
  new HttpError(401, message, "UNAUTHORIZED");
export const forbidden = (message = "Forbidden") => new HttpError(403, message, "FORBIDDEN");
export const notFound = (message = "Not found") => new HttpError(404, message, "NOT_FOUND");
export const conflict = (message: string, details?: unknown) =>
  new HttpError(409, message, "CONFLICT", details);
export const tooMany = (message = "Too many requests") =>
  new HttpError(429, message, "RATE_LIMITED");
