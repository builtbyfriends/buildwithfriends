export * as SecretVaultDurableObject from "./vault-do.js"

import { makeDurableObjectSecretStore } from "terces/store-do"
import type { DoSqlStorage } from "terces/store-do"
import type { Secret } from "terces/schema"
import type { SecretActor, SecretStoreBackend, StoredIntakeRow, StoredSecretRow, StoredSessionRow } from "terces/vault"
import type { FetchableBinding } from "../env.js"

const RPC_URL = "https://secret-vault.internal/__rpc__"

type VaultRpcRequest =
  | { readonly method: "insertSecret"; readonly row: StoredSecretRow }
  | { readonly method: "updateSecret"; readonly row: StoredSecretRow }
  | { readonly method: "getSecret"; readonly id: Secret.ID }
  | { readonly method: "listSecrets" }
  | { readonly method: "listSecretsForActor"; readonly actor: SecretActor; readonly now: number }
  | { readonly method: "insertGrant"; readonly grant: Secret.Grant }
  | { readonly method: "getGrant"; readonly id: Secret.GrantID }
  | { readonly method: "revokeGrant"; readonly id: Secret.GrantID; readonly revokedAt: number }
  | { readonly method: "listGrants"; readonly secretID?: Secret.ID }
  | { readonly method: "listGrantsForSecrets"; readonly secretIDs: ReadonlyArray<Secret.ID> }
  | { readonly method: "insertReceipt"; readonly receipt: Secret.Receipt }
  | {
      readonly method: "listReceipts"
      readonly filter?: { readonly secretID?: Secret.ID; readonly actorEmail?: string }
    }
  | { readonly method: "insertIntake"; readonly row: StoredIntakeRow }
  | { readonly method: "getIntakeByHash"; readonly tokenHash: string }
  | { readonly method: "claimIntake"; readonly id: Secret.IntakeID; readonly now: number }
  | { readonly method: "unclaimIntake"; readonly id: Secret.IntakeID; readonly claimedAt: number }
  | {
      readonly method: "completeIntake"
      readonly id: Secret.IntakeID
      readonly secretID: Secret.ID
      readonly completedAt: number
    }
  | { readonly method: "insertSession"; readonly row: StoredSessionRow }
  | { readonly method: "getSession"; readonly id: Secret.SessionID }
  | { readonly method: "getSessionByHash"; readonly tokenHash: string }
  | { readonly method: "revokeSession"; readonly id: Secret.SessionID; readonly revokedAt: number }
  | { readonly method: "listSessions"; readonly actorEmail?: string }

interface RpcEnvelope<T> {
  readonly result?: T
  readonly error?: string
}

async function dispatchRpc(store: SecretStoreBackend, body: VaultRpcRequest): Promise<Response> {
  switch (body.method) {
    case "insertSecret":
      await store.insertSecret(body.row)
      return Response.json({ result: true })
    case "updateSecret":
      await store.updateSecret(body.row)
      return Response.json({ result: true })
    case "getSecret":
      return Response.json({ result: (await store.getSecret(body.id)) ?? null })
    case "listSecrets":
      return Response.json({ result: await store.listSecrets() })
    case "listSecretsForActor":
      return Response.json({
        result: store.listSecretsForActor
          ? await store.listSecretsForActor(body.actor, body.now)
          : await store.listSecrets(),
      })
    case "insertGrant":
      await store.insertGrant(body.grant)
      return Response.json({ result: true })
    case "getGrant":
      return Response.json({ result: store.getGrant ? ((await store.getGrant(body.id)) ?? null) : null })
    case "revokeGrant":
      return Response.json({ result: (await store.revokeGrant(body.id, body.revokedAt)) ?? null })
    case "listGrants":
      return Response.json({ result: await store.listGrants(body.secretID) })
    case "listGrantsForSecrets":
      return Response.json({
        result: store.listGrantsForSecrets
          ? await store.listGrantsForSecrets(body.secretIDs)
          : await store.listGrants(),
      })
    case "insertReceipt":
      await store.insertReceipt(body.receipt)
      return Response.json({ result: true })
    case "listReceipts":
      return Response.json({ result: await store.listReceipts(body.filter) })
    case "insertIntake":
      await store.insertIntake(body.row)
      return Response.json({ result: true })
    case "getIntakeByHash":
      return Response.json({ result: (await store.getIntakeByHash(body.tokenHash)) ?? null })
    case "claimIntake":
      return Response.json({ result: store.claimIntake ? await store.claimIntake(body.id, body.now) : false })
    case "unclaimIntake":
      if (store.unclaimIntake) await store.unclaimIntake(body.id, body.claimedAt)
      return Response.json({ result: true })
    case "completeIntake":
      await store.completeIntake(body.id, body.secretID, body.completedAt)
      return Response.json({ result: true })
    case "insertSession":
      if (store.insertSession) await store.insertSession(body.row)
      return Response.json({ result: true })
    case "getSession":
      return Response.json({ result: store.getSession ? ((await store.getSession(body.id)) ?? null) : null })
    case "getSessionByHash":
      return Response.json({
        result: store.getSessionByHash ? ((await store.getSessionByHash(body.tokenHash)) ?? null) : null,
      })
    case "revokeSession":
      return Response.json({
        result: store.revokeSession ? ((await store.revokeSession(body.id, body.revokedAt)) ?? null) : null,
      })
    case "listSessions":
      return Response.json({ result: store.listSessions ? await store.listSessions(body.actorEmail) : [] })
    default:
      return Response.json({ error: "Unsupported secret store method." }, { status: 400 })
  }
}

export class SecretVaultDO {
  private readonly store: SecretStoreBackend

  constructor(ctx: { readonly storage: { readonly sql: DoSqlStorage } }) {
    this.store = makeDurableObjectSecretStore(ctx.storage.sql)
  }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 })
    try {
      const body = await request.json<VaultRpcRequest>()
      return await dispatchRpc(this.store, body)
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Secret store error."
      const safe = msg.startsWith("Optimistic lock conflict") ? msg : "Secret store operation failed."
      return Response.json({ error: safe }, { status: 500 })
    }
  }
}

export function makeDurableObjectSecretStoreClient(stub: FetchableBinding): SecretStoreBackend {
  const send = async <T>(req: VaultRpcRequest): Promise<T> => {
    const response = await stub.fetch(
      new Request(RPC_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
      }),
    )
    const payload = await response.json<RpcEnvelope<T>>()
    if (!response.ok || payload.error || payload.result === undefined) {
      throw new Error(payload.error ?? `SecretVaultDO RPC ${req.method} failed (${response.status})`)
    }
    return payload.result
  }

  const sendVoid = async (req: VaultRpcRequest): Promise<void> => {
    await send<boolean>(req)
  }

  const sendOptional = async <T>(req: VaultRpcRequest): Promise<T | undefined> => {
    const result = await send<T | null>(req)
    return result === null ? undefined : result
  }

  return {
    insertSecret: (row) => sendVoid({ method: "insertSecret", row }),
    updateSecret: (row) => sendVoid({ method: "updateSecret", row }),
    getSecret: (id) => sendOptional<StoredSecretRow>({ method: "getSecret", id }),
    listSecrets: () => send<ReadonlyArray<StoredSecretRow>>({ method: "listSecrets" }),
    listSecretsForActor: (actor, now) =>
      send<ReadonlyArray<StoredSecretRow>>({ method: "listSecretsForActor", actor, now }),
    insertGrant: (grant) => sendVoid({ method: "insertGrant", grant }),
    getGrant: (id) => sendOptional<Secret.Grant>({ method: "getGrant", id }),
    revokeGrant: (id, revokedAt) => sendOptional<Secret.Grant>({ method: "revokeGrant", id, revokedAt }),
    listGrants: (secretID) => send<ReadonlyArray<Secret.Grant>>({ method: "listGrants", secretID }),
    listGrantsForSecrets: (secretIDs) =>
      send<ReadonlyArray<Secret.Grant>>({ method: "listGrantsForSecrets", secretIDs }),
    insertReceipt: (receipt) => sendVoid({ method: "insertReceipt", receipt }),
    listReceipts: (filter) => send<ReadonlyArray<Secret.Receipt>>({ method: "listReceipts", filter }),
    insertIntake: (row) => sendVoid({ method: "insertIntake", row }),
    getIntakeByHash: (tokenHash) => sendOptional<StoredIntakeRow>({ method: "getIntakeByHash", tokenHash }),
    claimIntake: (id, now) => send<boolean>({ method: "claimIntake", id, now }),
    unclaimIntake: (id, claimedAt) => sendVoid({ method: "unclaimIntake", id, claimedAt }),
    completeIntake: (id, secretID, completedAt) => sendVoid({ method: "completeIntake", id, secretID, completedAt }),
    insertSession: (row) => sendVoid({ method: "insertSession", row }),
    getSession: (id) => sendOptional<StoredSessionRow>({ method: "getSession", id }),
    getSessionByHash: (tokenHash) => sendOptional<StoredSessionRow>({ method: "getSessionByHash", tokenHash }),
    revokeSession: (id, revokedAt) => sendOptional<StoredSessionRow>({ method: "revokeSession", id, revokedAt }),
    listSessions: (actorEmail) => send<ReadonlyArray<StoredSessionRow>>({ method: "listSessions", actorEmail }),
  }
}
