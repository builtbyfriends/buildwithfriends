import type { OpenAuth } from "@bwf/db/auth/openauth"
import type { ControlPlaneStore } from "@bwf/db/control-plane/repository"
import type { Hub } from "@bwf/schema/hub"
import { Profile } from "@bwf/schema/profile"
import { Tenant } from "@bwf/schema/tenant"
import type { User } from "@bwf/schema/user"
import { Effect, Option, Schema } from "effect"
import { accountCaller, json } from "./account-routes.js"
import { forgetProfile } from "./membership-cache.js"

export const PROFILE_PATH = "/api/account/profile"
export const PICTURES_PATH = "/api/pictures"
const MAX_PICTURE_BYTES = 512 * 1024
const MAX_PICTURE_SIDE = 512
// The signature, and the header chunk that has the size.
const PNG_START = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]

interface StoredPicture {
  readonly size: number
}

/** The part of an R2 bucket that pictures need. */
export interface PictureBucket {
  readonly put: (
    key: string,
    value: Uint8Array,
    options: { readonly httpMetadata: { readonly contentType: string } },
  ) => Promise<StoredPicture | null>
  readonly head: (key: string) => Promise<StoredPicture | null>
  readonly get: (key: string) => Promise<{
    readonly arrayBuffer: () => Promise<ArrayBuffer>
    readonly httpMetadata?: { readonly contentType?: string }
  } | null>
}

const decodeBase = Schema.decodeUnknownOption(Profile.UpdateBaseInput)
const decodeSpace = Schema.decodeUnknownOption(Profile.UpdateSpaceInput)
const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)
const pictureKey = (hash: string) => `profile-pictures/${hash}`

export async function handleProfileRoute(input: {
  readonly request: Request
  readonly pathname: string
  readonly auth: OpenAuth.Interface
  readonly store: ControlPlaneStore.Interface
  readonly pictures?: PictureBucket
  readonly publish: (userID: User.ID, payloads: ReadonlyArray<Hub.Payload>) => Effect.Effect<void>
}): Promise<Response> {
  const caller = await accountCaller(input)
  if (caller instanceof Response) return caller
  const { request, pathname, store } = input
  const method = request.method.toUpperCase()

  if (pathname === PICTURES_PATH && method === "POST") return savePicture(request, input.pictures)
  if (pathname.startsWith(`${PICTURES_PATH}/`) && method === "GET") {
    return servePicture(pathname.slice(PICTURES_PATH.length + 1), input.pictures)
  }
  if (pathname === PROFILE_PATH && method === "GET") {
    const profile = await Effect.runPromise(store.getProfile(caller.userID))
    return profile ? json(200, profile) : notFound("This account is gone.")
  }
  if (method !== "PATCH") return json(405, { _tag: "Bwf.InvalidRequestError", message: "Method not allowed." })

  const body: unknown = await request.json().catch(() => undefined)
  const now = Date.now()
  if (pathname === PROFILE_PATH) {
    const patch = decodeBase(body)
    if (Option.isNone(patch)) return invalid("This profile can't be saved as it is.")
    if (!(await pictureExists(patch.value.picture, input.pictures))) return invalid("Upload the picture first.")
    await Effect.runPromise(store.updateBaseProfile({ userID: caller.userID, patch: patch.value, now }))
    return saved(input, caller.userID)
  }

  const tenantID = decodeTenantID(pathname.slice(PROFILE_PATH.length + 1))
  const patch = decodeSpace(body)
  if (Option.isNone(tenantID)) return notFound("You are not in this space.")
  if (Option.isNone(patch)) return invalid("This profile can't be saved as it is.")
  if (!(await pictureExists(patch.value.picture, input.pictures))) return invalid("Upload the picture first.")
  const refusal = await Effect.runPromise(
    store.updateSpaceProfile({ userID: caller.userID, tenantID: tenantID.value, patch: patch.value, now }).pipe(
      Effect.match({
        onFailure: (error) => json(error._tag === "Bwf.NotFoundError" ? 404 : 400, error),
        onSuccess: () => undefined,
      }),
    ),
  )
  return refusal ?? saved(input, caller.userID, tenantID.value)
}

/** Tells everyone who sees the changed profile to read it again. */
async function saved(
  input: {
    readonly store: ControlPlaneStore.Interface
    readonly publish: (userID: User.ID, payloads: ReadonlyArray<Hub.Payload>) => Effect.Effect<void>
  },
  userID: User.ID,
  only?: Tenant.ID,
): Promise<Response> {
  forgetProfile(userID)
  const profile = await Effect.runPromise(input.store.getProfile(userID))
  if (!profile) return notFound("This account is gone.")
  const tenants = only ? [only] : profile.spaces.map((space) => space.tenantID)
  await Effect.runPromise(
    Effect.flatMap(input.store.listMemberUserIDsForTenants(tenants), (members) =>
      Effect.forEach(
        members,
        (member) => input.publish(member.userID, [{ type: "member.updated", tenantID: member.tenantID, userID }]),
        { concurrency: 16, discard: true },
      ),
    ),
  )
  return json(200, profile)
}

async function pictureExists(picture: Profile.Picture | null | undefined, bucket: PictureBucket | undefined) {
  if (!picture || picture === "letter") return true
  return Boolean(await bucket?.head(pictureKey(picture)))
}

async function savePicture(request: Request, bucket: PictureBucket | undefined): Promise<Response> {
  if (!bucket) return json(503, { _tag: "Bwf.ServiceUnavailableError", message: "Pictures can't be stored here." })
  const tooLarge = json(413, { _tag: "Bwf.InvalidRequestError", message: "The picture is larger than 512 KB." })
  if (Number(request.headers.get("content-length") ?? 0) > MAX_PICTURE_BYTES) return tooLarge
  const bytes = new Uint8Array(await request.arrayBuffer())
  if (bytes.byteLength > MAX_PICTURE_BYTES) return tooLarge
  if (!isPicture(bytes)) return invalid("Use a PNG picture of at most 512 by 512.")
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  const hash = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("")
  await bucket.put(pictureKey(hash), bytes, { httpMetadata: { contentType: "image/png" } })
  return json(201, { picture: hash })
}

async function servePicture(hash: string, bucket: PictureBucket | undefined): Promise<Response> {
  const stored = /^[0-9a-f]{64}$/u.test(hash) ? await bucket?.get(pictureKey(hash)) : undefined
  if (!stored) return notFound("This picture is gone.")
  return new Response(await stored.arrayBuffer(), {
    headers: {
      "content-type": stored.httpMetadata?.contentType ?? "application/octet-stream",
      "cache-control": "private, max-age=31536000, immutable",
      "x-content-type-options": "nosniff",
    },
  })
}

/** The app sends small PNG pictures. A photo as it came from a camera can say where it was taken, so it isn't taken. */
function isPicture(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 33 || !PNG_START.every((byte, at) => bytes[at] === byte)) return false
  const view = new DataView(bytes.buffer, bytes.byteOffset)
  const [width, height] = [view.getUint32(16), view.getUint32(20)]
  return width > 0 && height > 0 && width <= MAX_PICTURE_SIDE && height <= MAX_PICTURE_SIDE
}

const invalid = (message: string) => json(400, { _tag: "Bwf.InvalidRequestError", message })
const notFound = (message: string) => json(404, { _tag: "Bwf.NotFoundError", message })
