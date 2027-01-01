import { BwfError } from "@bwf/schema/error"
import type { User } from "@bwf/schema/user"
import { Context } from "effect"
import { HttpApiMiddleware } from "effect/http-api"

export class CurrentUser extends Context.Service<CurrentUser, User.Info>()("@bwf/CurrentUser") {}

export class AuthMiddleware extends HttpApiMiddleware.Service<AuthMiddleware, { provides: CurrentUser }>()(
  "@bwf/HttpApiAuth",
  {
    error: [BwfError.UnauthorizedError, BwfError.ForbiddenError],
  },
) {}
