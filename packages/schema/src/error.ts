export * as BwfError from "./error.js"

import { Schema } from "effect"

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  "Bwf.UnauthorizedError",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class ForbiddenError extends Schema.TaggedError<ForbiddenError>()(
  "Bwf.ForbiddenError",
  { message: Schema.String },
  { httpApiStatus: 403 },
) {}

export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  "Bwf.NotFoundError",
  {
    resource: Schema.String,
    id: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 404 },
) {}

export class ConflictError extends Schema.TaggedError<ConflictError>()(
  "Bwf.ConflictError",
  {
    resource: Schema.String,
    message: Schema.String,
  },
  { httpApiStatus: 409 },
) {}

export class InvalidRequestError extends Schema.TaggedError<InvalidRequestError>()(
  "Bwf.InvalidRequestError",
  {
    message: Schema.String,
    field: Schema.optional(Schema.String),
  },
  { httpApiStatus: 400 },
) {}

export class ServiceUnavailableError extends Schema.TaggedError<ServiceUnavailableError>()(
  "Bwf.ServiceUnavailableError",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {}
