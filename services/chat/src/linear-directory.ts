import { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import { HyperdrivePostgres } from "@bwf/db/db/hyperdrive"
import { OpenCodeInternalPaths, opencodeInternalUrl } from "@bwf/protocol/internal/do-rpc"
import { LinearMap } from "./linear/map.js"
import type { LinearSync } from "./linear/sync.js"
import { GitHub } from "@bwf/schema/github"
import { Project } from "@bwf/schema/project"
import { Slug } from "@bwf/schema/schema"
import type { Tenant } from "@bwf/schema/tenant"
import { Effect, Schema } from "effect"

const decodeCoordinator = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))

export function linearDirectory(input: {
  readonly tenantID: Tenant.ID
  readonly connectionString: string
  readonly askOpenCode: (request: Request) => Promise<Response>
}): LinearSync.Directory {
  const run = <A, E>(use: (store: ControlPlaneStore.Interface) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(ControlPlaneStore.Service, use).pipe(
        Effect.provide(HyperdrivePostgres.storeLayer(input.connectionString)),
        Effect.scoped,
      ),
    )
  const { tenantID } = input

  return {
    members: async () => {
      const members = await run((store) => store.listMemberEmails(tenantID))
      return members.map((member) => ({ id: member.userID, email: member.email, name: member.name }))
    },
    projects: () => run((store) => store.listProjects(tenantID)),
    updateProject: async (id, values) => {
      await run((store) =>
        store.updateProject({
          tenantID,
          projectID: Project.ID.make(id),
          name: values.name,
          status: values.status,
          summary: values.summary || null,
          icon: values.icon,
          now: Date.now(),
        }),
      )
    },
    createProject: async (values) => {
      const { project, installations } = await run((store) =>
        Effect.gen(function* () {
          const projects = yield* store.listProjects(tenantID)
          const base = LinearMap.slug(values.name)
          // A try that was cut off can have left the project without its coordinator.
          const existing = projects.find((item) => item.name === values.name && !item.coordinatorSessionID)
          const created = existing
            ? existing
            : yield* Effect.gen(function* () {
                let number = 1
                while (true) {
                  const candidate = number === 1 ? base : `${base}-${number}`
                  number += 1
                  if (projects.some((p) => p.slug === candidate)) continue
                  const result = yield* store
                    .createProject({
                      id: Project.ID.create(),
                      tenantID,
                      slug: Slug.make(candidate),
                      name: values.name,
                      status: values.status,
                      ...(values.summary ? { summary: values.summary } : null),
                      icon: values.icon,
                      now: Date.now(),
                    })
                    .pipe(
                      Effect.match({
                        onFailure: (error) => (error._tag === "Bwf.ConflictError" ? undefined : error),
                        onSuccess: (row) => row,
                      }),
                    )
                  if (result === undefined) continue
                  if ("_tag" in result) return yield* Effect.fail(result)
                  return result
                }
              })
          const installs = yield* store.listGitHubInstallations(tenantID)
          return { project: created, installations: installs }
        }),
      )
      const response = await input.askOpenCode(
        new Request(opencodeInternalUrl(OpenCodeInternalPaths.coordinatorSession), {
          method: "POST",
          headers: { "content-type": "application/json", "x-bwf-tenant-id": tenantID },
          body: JSON.stringify({
            projectID: project.id,
            title: `${project.name} Coordinator`,
            projectName: project.name,
            ...GitHub.accessOf(installations),
          }),
        }),
      )
      if (!response.ok) throw new Error(`The coordinator of ${project.id} could not be made (${response.status}).`)
      const { id } = decodeCoordinator(await response.json())
      return run((store) =>
        store.bindProjectCoordinatorSession({
          tenantID,
          projectID: project.id,
          coordinatorSessionID: id,
          now: Date.now(),
        }),
      )
    },
  }
}
