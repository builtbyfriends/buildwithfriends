export * as HyperdrivePostgres from "./hyperdrive.js"

import { drizzle } from "drizzle-orm/node-postgres"
import { Effect, Layer } from "effect"
import { Client } from "pg"
import { ControlPlaneStore } from "../control-plane/repository.js"
import { PostgresControlPlaneStore } from "../control-plane/postgres.js"

/**
 * Provides a lazily-connected per-request `node-postgres` Control Plane store against
 * Cloudflare Hyperdrive (PlanetScale Postgres). Requests that hit edge caches and never
 * invoke a store method open zero Postgres connections.
 */
export const storeLayer = (connectionString: string) =>
  Layer.unwrap(
    Effect.gen(function* () {
      let pgClient: Client | undefined
      let connecting: Promise<ControlPlaneStore.Interface> | undefined

      yield* Effect.addFinalizer(() => {
        const client = pgClient
        return client ? Effect.promise(() => client.end()).pipe(Effect.ignore) : Effect.void
      })

      const ensureStore = () =>
        Effect.promise(() => {
          if (connecting) return connecting
          connecting = (async () => {
            const next = new Client({
              connectionString,
              connectionTimeoutMillis: 5_000,
              statement_timeout: 15_000,
              idle_in_transaction_session_timeout: 15_000,
            })
            next.on("error", () => {})
            try {
              await next.connect()
            } catch (error) {
              connecting = undefined
              await next.end().catch(() => undefined)
              throw error
            }
            pgClient = next
            return Effect.runSync(
              Effect.provide(
                Effect.gen(function* () {
                  return yield* ControlPlaneStore.Service
                }),
                PostgresControlPlaneStore.layer(drizzle({ client: next })),
              ),
            )
          })()
          return connecting
        })

      const lazyStore = ControlPlaneStore.Service.of({
        upsertUser: (input) => Effect.flatMap(ensureStore(), (s) => s.upsertUser(input)),
        getUser: (userID) => Effect.flatMap(ensureStore(), (s) => s.getUser(userID)),
        findUserByEmail: (email) => Effect.flatMap(ensureStore(), (s) => s.findUserByEmail(email)),
        listTenantsForUser: (userID) => Effect.flatMap(ensureStore(), (s) => s.listTenantsForUser(userID)),
        createTenantWithOwner: (input) => Effect.flatMap(ensureStore(), (s) => s.createTenantWithOwner(input)),
        getMembership: (tenantID, userID) => Effect.flatMap(ensureStore(), (s) => s.getMembership(tenantID, userID)),
        updateTenant: (input) => Effect.flatMap(ensureStore(), (s) => s.updateTenant(input)),
        listMembers: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listMembers(tenantID)),
        listMemberUserIDsForTenants: (tenantIDs) =>
          Effect.flatMap(ensureStore(), (s) => s.listMemberUserIDsForTenants(tenantIDs)),
        listMemberEmails: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listMemberEmails(tenantID)),
        getProfile: (userID) => Effect.flatMap(ensureStore(), (s) => s.getProfile(userID)),
        updateBaseProfile: (input) => Effect.flatMap(ensureStore(), (s) => s.updateBaseProfile(input)),
        updateSpaceProfile: (input) => Effect.flatMap(ensureStore(), (s) => s.updateSpaceProfile(input)),
        updateMemberRole: (input) => Effect.flatMap(ensureStore(), (s) => s.updateMemberRole(input)),
        removeMember: (tenantID, userID) => Effect.flatMap(ensureStore(), (s) => s.removeMember(tenantID, userID)),
        clearLandingChannel: (tenantID, userID) =>
          Effect.flatMap(ensureStore(), (s) => s.clearLandingChannel(tenantID, userID)),
        blockMember: (input) => Effect.flatMap(ensureStore(), (s) => s.blockMember(input)),
        unblockMember: (tenantID, userID) => Effect.flatMap(ensureStore(), (s) => s.unblockMember(tenantID, userID)),
        listBlocks: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listBlocks(tenantID)),
        createInviteLink: (input) => Effect.flatMap(ensureStore(), (s) => s.createInviteLink(input)),
        listInviteLinks: (tenantID, now) => Effect.flatMap(ensureStore(), (s) => s.listInviteLinks(tenantID, now)),
        getInviteLink: (code) => Effect.flatMap(ensureStore(), (s) => s.getInviteLink(code)),
        cancelInviteLink: (code, now) => Effect.flatMap(ensureStore(), (s) => s.cancelInviteLink(code, now)),
        joinWithInviteLink: (input) => Effect.flatMap(ensureStore(), (s) => s.joinWithInviteLink(input)),
        cancelInvite: (tenantID, inviteID) => Effect.flatMap(ensureStore(), (s) => s.cancelInvite(tenantID, inviteID)),
        listInvitesForTenant: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listInvitesForTenant(tenantID)),
        listPendingInvitesForEmail: (email, now) =>
          Effect.flatMap(ensureStore(), (s) => s.listPendingInvitesForEmail(email, now)),
        listPendingInvitesForEmails: (emails, now) =>
          Effect.flatMap(ensureStore(), (s) => s.listPendingInvitesForEmails(emails, now)),
        acceptInvite: (input) => Effect.flatMap(ensureStore(), (s) => s.acceptInvite(input)),
        createInvite: (input) => Effect.flatMap(ensureStore(), (s) => s.createInvite(input)),
        listChannels: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listChannels(tenantID)),
        getChannel: (tenantID, channelID) => Effect.flatMap(ensureStore(), (s) => s.getChannel(tenantID, channelID)),
        createChannel: (input) => Effect.flatMap(ensureStore(), (s) => s.createChannel(input)),
        bindChannelSession: (input) => Effect.flatMap(ensureStore(), (s) => s.bindChannelSession(input)),
        setChannelRepo: (input) => Effect.flatMap(ensureStore(), (s) => s.setChannelRepo(input)),
        updateChannel: (input) => Effect.flatMap(ensureStore(), (s) => s.updateChannel(input)),
        deleteChannel: (tenantID, channelID) =>
          Effect.flatMap(ensureStore(), (s) => s.deleteChannel(tenantID, channelID)),
        listGitHubInstallations: (tenantID) =>
          Effect.flatMap(ensureStore(), (s) => s.listGitHubInstallations(tenantID)),
        listTenantIDsByGitHubInstallation: (installationID) =>
          Effect.flatMap(ensureStore(), (s) => s.listTenantIDsByGitHubInstallation(installationID)),
        addGitHubInstallations: (input) => Effect.flatMap(ensureStore(), (s) => s.addGitHubInstallations(input)),
        chooseGitHubRepositories: (tenantID, installationID, choice) =>
          Effect.flatMap(ensureStore(), (s) => s.chooseGitHubRepositories(tenantID, installationID, choice)),
        removeGitHubInstallation: (tenantID, installationID) =>
          Effect.flatMap(ensureStore(), (s) => s.removeGitHubInstallation(tenantID, installationID)),
        getBraidSource: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.getBraidSource(tenantID)),
        setBraidSource: (input) => Effect.flatMap(ensureStore(), (s) => s.setBraidSource(input)),
        removeBraidSource: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.removeBraidSource(tenantID)),
        listProjects: (tenantID) => Effect.flatMap(ensureStore(), (s) => s.listProjects(tenantID)),
        findProjectsByRepo: (repo) => Effect.flatMap(ensureStore(), (s) => s.findProjectsByRepo(repo)),
        getProject: (tenantID, projectID) => Effect.flatMap(ensureStore(), (s) => s.getProject(tenantID, projectID)),
        createProject: (input) => Effect.flatMap(ensureStore(), (s) => s.createProject(input)),
        updateProject: (input) => Effect.flatMap(ensureStore(), (s) => s.updateProject(input)),
        bindProjectCoordinatorSession: (input) =>
          Effect.flatMap(ensureStore(), (s) => s.bindProjectCoordinatorSession(input)),
        deleteProject: (tenantID, projectID) =>
          Effect.flatMap(ensureStore(), (s) => s.deleteProject(tenantID, projectID)),
        createAgentApiToken: (input) => Effect.flatMap(ensureStore(), (s) => s.createAgentApiToken(input)),
        listAgentApiTokens: (userID) => Effect.flatMap(ensureStore(), (s) => s.listAgentApiTokens(userID)),
        findAgentApiTokenByHash: (tokenHash) =>
          Effect.flatMap(ensureStore(), (s) => s.findAgentApiTokenByHash(tokenHash)),
        touchAgentApiTokenLastUsed: (id, now) =>
          Effect.flatMap(ensureStore(), (s) => s.touchAgentApiTokenLastUsed(id, now)),
        revokeAgentApiToken: (userID, tokenID, now) =>
          Effect.flatMap(ensureStore(), (s) => s.revokeAgentApiToken(userID, tokenID, now)),
        listUserEmails: (userID) => Effect.flatMap(ensureStore(), (s) => s.listUserEmails(userID)),
        createEmailLinkCode: (input) => Effect.flatMap(ensureStore(), (s) => s.createEmailLinkCode(input)),
        verifyAndLinkUserEmail: (input) => Effect.flatMap(ensureStore(), (s) => s.verifyAndLinkUserEmail(input)),
        updateUserEmail: (input) => Effect.flatMap(ensureStore(), (s) => s.updateUserEmail(input)),
        unlinkUserEmail: (userID, email) => Effect.flatMap(ensureStore(), (s) => s.unlinkUserEmail(userID, email)),
      })

      return Layer.succeed(ControlPlaneStore.Service, lazyStore)
    }),
  )
