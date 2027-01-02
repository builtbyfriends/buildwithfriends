import { GitHubApp } from "@bwf/core/github/app"
import type { GitHubSource } from "@bwf/core/github/source"
import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { ControlPlane } from "@bwf/db/control-plane/service"
import { CurrentUser } from "@bwf/protocol/middleware/auth"
import { BwfError } from "@bwf/schema/error"
import { GitHub } from "@bwf/schema/github"
import { Source } from "@bwf/schema/source"
import type { Tenant } from "@bwf/schema/tenant"
import { Effect, Option, Schema } from "effect"
import { installationOf } from "./braid-repos.js"

const decodeRepository = Schema.decodeUnknownOption(GitHub.RepositoryName)

const missing = (id: string) =>
  new BwfError.NotFoundError({ resource: "source", id, message: "This isn't in the repository." })

/** The repositories that someone chose for a tenant. */
export const listSources = Effect.fn("EdgeGateway.listSources")(function* (tenantID: Tenant.ID) {
  const user = yield* CurrentUser
  const control = yield* ControlPlane.Service
  yield* control.authorize(user.id, tenantID, "tenant.read")
  const store = yield* ControlPlaneStore.Service
  const github = yield* GitHubApp.Service
  const linked = yield* store.listGitHubInstallations(tenantID)
  const access = GitHub.accessOf(linked)
  const found = yield* Effect.forEach(
    linked.filter((account) => account.allRepositories || account.repositories.length > 0),
    (account) => github.installationRepositories(account.id),
    { concurrency: 4 },
  )
  return found
    .flat()
    .filter((repo) => GitHub.covers(access, repo.installationID, repo.fullName))
    .map((repo) => new Source.Repository({ name: repo.fullName, private: repo.private, branch: repo.defaultBranch }))
})

/** Reads a repository for someone in a tenant that chose it. To everyone else it doesn't exist. */
export const readSource = Effect.fn("EdgeGateway.readSource")(function* <A>(
  params: { readonly tenantID: Tenant.ID; readonly owner: string; readonly name: string },
  read: (
    source: GitHubSource.Interface,
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
  ) => Promise<A | undefined>,
) {
  const user = yield* CurrentUser
  const control = yield* ControlPlane.Service
  yield* control.authorize(user.id, params.tenantID, "tenant.read")
  const id = `${params.owner}/${params.name}`
  const repo = Option.getOrUndefined(decodeRepository(id))
  const store = yield* ControlPlaneStore.Service
  const linked = yield* store.listGitHubInstallations(params.tenantID)
  if (!repo || linked.length === 0) return yield* missing(id)
  const installation = yield* installationOf(repo)
  if (installation === undefined || !GitHub.covers(GitHub.accessOf(linked), installation, repo)) {
    return yield* missing(id)
  }
  const github = yield* GitHubApp.Service
  const found = yield* github.source((source) => read(source, installation, repo))
  return found === undefined ? yield* missing(id) : found
})
