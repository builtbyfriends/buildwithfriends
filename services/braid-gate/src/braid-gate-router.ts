import { Option } from "effect"
import type { BisectObservation } from "./aimd-bisect.js"
import type { ChatBundleInput } from "./chat-provenance.js"
import type { MergeConflict, MergePlanRequest } from "./merge-cascade.js"
import {
  decodeBisectObservations,
  decodeChatTurns,
  decodeCheckReceipt,
  decodeCheckReceipts,
  decodeEntityAttributions,
  decodeMergedParts,
  decodeParts,
  decodeProofArtifacts,
  decodeStringArray,
} from "./schemas.js"
import type { ForkRequest, LandRequest, PromoteRequest, QuarantineRequest } from "./types.js"
import type { BraidGateCore } from "./braid-gate-core.js"

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | readonly JsonValue[] | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

type BisectRequest = {
  bundleIds: string[]
  observations: BisectObservation[]
  confidenceThreshold?: number
}

type ParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

const MAX_BODY_BYTES = 1_048_576
const HEX_SHA_RE = /^[0-9a-f]{40}$/
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/

function isMutatingMethod(method: string): boolean {
  return method === "POST" || method === "PUT" || method === "PATCH"
}

export async function handleBraidGateRequest(core: BraidGateCore, request: Request): Promise<Response> {
  const url = new URL(request.url)

  if (isMutatingMethod(request.method)) {
    const contentLength = Number(request.headers.get("content-length") ?? "0")
    if (Number.isFinite(contentLength) && contentLength > MAX_BODY_BYTES) {
      return Response.json({ error: "Payload too large" }, { status: 413 })
    }
  }

  if (request.method === "GET" && url.pathname === "/") {
    return Response.json({
      ok: true,
      service: "bwf-braid-gate",
      endpoints: [
        "GET /health",
        "GET /train/status",
        "POST /train/tick",
        "GET /refs",
        "GET /repo",
        "POST /repo/token",
        "POST /forks",
        "GET /bundles",
        "GET /bundles/:id",
        "POST /bundles/land",
        "POST /bundles/promote",
        "GET /landings",
        "GET /landings/:sha",
        "PUT /landings/:sha/parts",
        "POST /landings/:sha/quarantine",
        "POST /context",
        "GET /context/:sha",
        "GET /context/:sha/messages",
        "GET /context/:sha/turns/:turnId",
        "POST /merge/plan",
        "POST /verify/bisect",
        "GET /mirror/jobs",
        "POST /mirror/drain",
        "GET /watch (WebSocket)",
      ],
    })
  }

  if (request.method === "GET" && url.pathname === "/health") {
    return Response.json({ ok: true, service: "bwf-braid-gate" })
  }

  if (request.method === "POST" && url.pathname === "/releases/notify") {
    const parsed = await parseOptionalJsonObject(request)
    if (!parsed.ok) return parsed.response
    const body = parsed.value
    return Response.json(
      core.notifyRelease({
        channel: typeof body.channel === "string" ? body.channel : undefined,
        version: typeof body.version === "string" ? body.version : undefined,
        build_number: typeof body.build_number === "string" ? body.build_number : undefined,
        sha: typeof body.sha === "string" ? body.sha : undefined,
        url: typeof body.url === "string" ? body.url : undefined,
      }),
    )
  }

  if (request.method === "GET" && url.pathname === "/train/status") {
    return Response.json(await core.status())
  }

  if (request.method === "GET" && url.pathname === "/refs") {
    return Response.json({ refs: core.listRefs() })
  }

  if (request.method === "GET" && url.pathname === "/bundles") {
    const limitParam = Number(url.searchParams.get("limit") ?? "50")
    const limit = Number.isFinite(limitParam) ? limitParam : 50
    const status = await core.status()
    return Response.json({ counts: status.bundles, bundles: core.listBundles(limit) })
  }

  if (request.method === "POST" && url.pathname === "/train/tick") {
    return Response.json(await core.tick())
  }

  if (request.method === "GET" && url.pathname === "/repo") {
    const result = await core.getCanonicalRepoInfo()
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/repo/token") {
    const parsed = await parseOptionalJsonObject(request)
    if (!parsed.ok) return parsed.response
    const body = parsed.value
    const result = await core.mintCanonicalRepoToken({
      scope: body.scope === "write" ? "write" : "read",
      ttlSeconds: isNumber(body.ttlSeconds) ? body.ttlSeconds : undefined,
    })
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/forks") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parseForkRequest(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    const result = await core.createTaskFork(validated.value)
    return Response.json(result.body, { status: result.status })
  }

  const forkDeleteMatch = url.pathname.match(/^\/forks\/([a-z0-9-]+)$/iu)
  if (request.method === "DELETE" && forkDeleteMatch?.[1]) {
    const result = await core.deleteTaskFork(forkDeleteMatch[1])
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/events/artifacts") {
    const expectedSecret = core.env.BRAID_ARTIFACTS_SECRET?.trim()
    if (expectedSecret) {
      const provided = request.headers.get("X-Braid-Artifacts-Secret") ?? ""
      if (provided !== expectedSecret) {
        return Response.json({ error: "Forbidden" }, { status: 403 })
      }
    }
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const rawType = isString(parsed.value.type) ? parsed.value.type : ""
    if (!rawType) return badRequest("Missing event type")
    const result = core.handleArtifactsEvent({
      type: rawType,
      source: isPlainObject(parsed.value.source) ? parsed.value.source : undefined,
      payload: isPlainObject(parsed.value.payload) ? parsed.value.payload : undefined,
    })
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/bundles/land") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parseLandRequest(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    const result = await core.landBundle(validated.value)
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/bundles/promote") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parsePromoteRequest(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    const result = await core.promoteMain(validated.value)
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "GET" && url.pathname === "/landings") {
    return Response.json(core.listLandings())
  }

  const landingMatch = url.pathname.match(/^\/landings\/([0-9a-f]{40})(\/parts|\/quarantine)?$/)
  if (landingMatch?.[1]) {
    const sha = landingMatch[1]
    if (request.method === "GET" && !landingMatch[2]) return Response.json(core.getLanding(sha))
    if (request.method === "PUT" && landingMatch[2] === "/parts") {
      const parsed = await parseJsonArray(request)
      if (!parsed.ok) return parsed.response
      const parts = decodeParts(parsed.value)
      if (Option.isNone(parts)) return badRequest("Request body must be an array of Part objects")
      core.saveParts(sha, [...parts.value])
      return Response.json({ saved: true })
    }
    if (request.method === "POST" && landingMatch[2] === "/quarantine") {
      const parsed = await parseJsonObject(request)
      if (!parsed.ok) return parsed.response
      const validated = parseQuarantineRequest(parsed.value)
      if (!validated.ok) return badRequest(validated.error)
      const result = await core.quarantineBundle(sha, validated.value)
      return Response.json(result.body, { status: result.status })
    }
  }

  const bundleMatch = url.pathname.match(/^\/bundles\/([^/]+)$/)
  if (request.method === "GET" && bundleMatch?.[1]) {
    const bundle = core.getBundle(bundleMatch[1])
    if (!bundle) return Response.json({ error: "Not found" }, { status: 404 })
    return Response.json(bundle)
  }

  if (request.method === "POST" && url.pathname === "/context") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parseChatBundleInput(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    const result = await core.uploadChatContext(validated.value)
    return Response.json(result.body, { status: result.status })
  }

  const turnMatch = url.pathname.match(/^\/context\/([^/]+)\/turns\/([^/]+)$/)
  if (request.method === "GET" && turnMatch?.[1] && turnMatch[2]) {
    const hasAcl = request.headers.get("X-Braid-Context-ACL") === "allow"
    const result = await core.fetchChatTurn(turnMatch[1], turnMatch[2], hasAcl)
    return Response.json(result.body, { status: result.status })
  }

  const messagesMatch = url.pathname.match(/^\/context\/([^/]+)\/messages$/)
  if (request.method === "GET" && messagesMatch?.[1]) {
    const hasAcl = request.headers.get("X-Braid-Context-ACL") === "allow"
    const result = await core.getChatMessages(messagesMatch[1], hasAcl)
    return Response.json(result.body, { status: result.status })
  }

  const contextMatch = url.pathname.match(/^\/context\/([^/]+)$/)
  if (request.method === "GET" && contextMatch?.[1]) {
    const hasAcl = request.headers.get("X-Braid-Context-ACL") === "allow"
    const result = await core.getChatContextSummary(contextMatch[1], hasAcl)
    return Response.json(result.body, { status: result.status })
  }

  if (request.method === "POST" && url.pathname === "/merge/plan") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parseMergePlanRequest(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    const plan = await core.planMerge(validated.value)
    return Response.json(plan)
  }

  if (request.method === "POST" && url.pathname === "/verify/bisect") {
    const parsed = await parseJsonObject(request)
    if (!parsed.ok) return parsed.response
    const validated = parseBisectRequest(parsed.value)
    if (!validated.ok) return badRequest(validated.error)
    return Response.json(core.evaluateTier2Bisection(validated.value))
  }

  if (request.method === "GET" && url.pathname === "/mirror/jobs") {
    return Response.json({ jobs: core.listMirrorJobs() })
  }

  if (request.method === "POST" && url.pathname === "/mirror/drain") {
    const result = await core.drainMirrorJobs()
    return Response.json(result.body, { status: result.status })
  }

  return Response.json({ error: "Not found" }, { status: 404 })
}

function isString(value: unknown): value is string {
  return Object.prototype.toString.call(value) === "[object String]"
}

function isNumber(value: unknown): value is number {
  return Object.prototype.toString.call(value) === "[object Number]"
}

function isBoolean(value: unknown): value is boolean {
  return Object.prototype.toString.call(value) === "[object Boolean]"
}

function isPlainObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function isJsonArray(value: unknown): value is JsonValue[] {
  return Array.isArray(value)
}

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 })
}

async function readBoundedText(
  request: Request,
): Promise<{ readonly ok: true; readonly text: string } | { readonly ok: false; readonly response: Response }> {
  if (!request.body) return { ok: true, text: "" }
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let totalBytes = 0
  try {
    while (true) {
      const step = await reader.read()
      if (step.done) break
      const chunk: unknown = step.value
      if (!(chunk instanceof Uint8Array)) continue
      totalBytes += chunk.byteLength
      if (totalBytes > MAX_BODY_BYTES) {
        await reader.cancel()
        return { ok: false, response: Response.json({ error: "Payload too large" }, { status: 413 }) }
      }
      chunks.push(chunk)
    }
  } finally {
    reader.releaseLock()
  }
  const combined = new Uint8Array(totalBytes)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { ok: true, text: new TextDecoder().decode(combined) }
}

async function parseOptionalJsonObject(
  request: Request,
): Promise<{ readonly ok: true; readonly value: JsonObject } | { readonly ok: false; readonly response: Response }> {
  const body = await readBoundedText(request)
  if (!body.ok) return body
  if (!body.text.trim()) return { ok: true, value: {} }
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return { ok: true, value: {} }
  }
  return { ok: true, value: isPlainObject(raw) ? raw : {} }
}

async function parseJsonObject(
  request: Request,
): Promise<{ readonly ok: true; readonly value: JsonObject } | { readonly ok: false; readonly response: Response }> {
  const body = await readBoundedText(request)
  if (!body.ok) return body
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return { ok: false, response: badRequest("Invalid JSON body") }
  }
  if (!isPlainObject(raw)) {
    return { ok: false, response: badRequest("Request body must be a JSON object") }
  }
  return { ok: true, value: raw }
}

async function parseJsonArray(
  request: Request,
): Promise<{ readonly ok: true; readonly value: JsonValue[] } | { readonly ok: false; readonly response: Response }> {
  const body = await readBoundedText(request)
  if (!body.ok) return body
  let raw: unknown
  try {
    raw = JSON.parse(body.text)
  } catch {
    return { ok: false, response: badRequest("Invalid JSON body") }
  }
  if (!isJsonArray(raw)) {
    return { ok: false, response: badRequest("Request body must be a JSON array") }
  }
  return { ok: true, value: raw }
}

function parseForkRequest(body: JsonObject): ParseResult<ForkRequest> {
  if (!isString(body.taskId)) return { ok: false, error: "Field 'taskId' must be a string" }
  return {
    ok: true,
    value: {
      taskId: body.taskId,
      ttlSeconds: isNumber(body.ttlSeconds) ? body.ttlSeconds : undefined,
    },
  }
}

function parseLandRequest(body: JsonObject): ParseResult<LandRequest> {
  if (!isString(body.id) || !SAFE_ID_RE.test(body.id)) {
    return { ok: false, error: "Field 'id' must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/" }
  }
  if (!isString(body.commitSha) || !HEX_SHA_RE.test(body.commitSha)) {
    return { ok: false, error: "Field 'commitSha' must be a 40-char lowercase hex SHA" }
  }
  if (!isString(body.parentSha) || !HEX_SHA_RE.test(body.parentSha)) {
    return { ok: false, error: "Field 'parentSha' must be a 40-char lowercase hex SHA" }
  }
  if (
    body.expectedShadowMainSha !== undefined &&
    (!isString(body.expectedShadowMainSha) || !HEX_SHA_RE.test(body.expectedShadowMainSha))
  ) {
    return { ok: false, error: "Field 'expectedShadowMainSha' must be a 40-char lowercase hex SHA" }
  }
  if (!isString(body.treeSha) || !HEX_SHA_RE.test(body.treeSha)) {
    return { ok: false, error: "Field 'treeSha' must be a 40-char lowercase hex SHA" }
  }
  if (!isString(body.baseTestSuiteSha) || !HEX_SHA_RE.test(body.baseTestSuiteSha)) {
    return { ok: false, error: "Field 'baseTestSuiteSha' must be a 40-char lowercase hex SHA" }
  }
  if (!isString(body.domain) || !SAFE_ID_RE.test(body.domain)) {
    return { ok: false, error: "Field 'domain' must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/" }
  }
  if (!isString(body.intent)) return { ok: false, error: "Field 'intent' must be a string" }
  if (!isString(body.author)) return { ok: false, error: "Field 'author' must be a string" }
  if (!isString(body.agent)) return { ok: false, error: "Field 'agent' must be a string" }

  if (!isJsonArray(body.touchedPaths) || !body.touchedPaths.every(isString)) {
    return { ok: false, error: "Field 'touchedPaths' must be an array of strings" }
  }
  const proofs = decodeProofArtifacts(body.proofs)
  if (Option.isNone(proofs)) return { ok: false, error: "Field 'proofs' must be an array of proof artifacts" }
  const receipts = decodeCheckReceipts(body.receipts)
  if (Option.isNone(receipts)) return { ok: false, error: "Field 'receipts' must be an array of valid check receipts" }
  const parts = body.parts === undefined ? undefined : Option.getOrUndefined(decodeParts(body.parts))
  if (body.parts !== undefined && parts === undefined) {
    return { ok: false, error: "Field 'parts' must be an array of Part objects" }
  }
  const merges = body.merges === undefined ? undefined : Option.getOrUndefined(decodeMergedParts(body.merges))
  if (body.merges !== undefined && merges === undefined) {
    return { ok: false, error: "Field 'merges' must be an array of MergedPart objects" }
  }

  return {
    ok: true,
    value: {
      id: body.id,
      commitSha: body.commitSha,
      parentSha: body.parentSha,
      expectedShadowMainSha: isString(body.expectedShadowMainSha) ? body.expectedShadowMainSha : undefined,
      treeSha: body.treeSha,
      baseTestSuiteSha: body.baseTestSuiteSha,
      domain: body.domain,
      touchedPaths: body.touchedPaths,
      intent: body.intent,
      entry: isString(body.entry) ? body.entry : undefined,
      author: body.author,
      agent: body.agent,
      chatRef: isString(body.chatRef) ? body.chatRef : undefined,
      proofs: [...proofs.value],
      receipts: [...receipts.value],
      parts: parts ? [...parts] : undefined,
      merges: merges ? [...merges] : undefined,
      irreversible: isBoolean(body.irreversible) ? body.irreversible : undefined,
    },
  }
}

function parsePromoteRequest(body: JsonObject): ParseResult<PromoteRequest> {
  if (!isString(body.sha) || !HEX_SHA_RE.test(body.sha)) {
    return { ok: false, error: "Field 'sha' must be a 40-char lowercase hex SHA" }
  }
  if (
    body.expectedMainSha !== undefined &&
    (!isString(body.expectedMainSha) || !HEX_SHA_RE.test(body.expectedMainSha))
  ) {
    return { ok: false, error: "Field 'expectedMainSha' must be a 40-char lowercase hex SHA" }
  }
  if (!isString(body.domain) || !SAFE_ID_RE.test(body.domain)) {
    return { ok: false, error: "Field 'domain' must match /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/" }
  }
  const bundleIds = decodeStringArray(body.bundleIds)
  if (Option.isNone(bundleIds) || !bundleIds.value.every((id) => SAFE_ID_RE.test(id))) {
    return { ok: false, error: "Field 'bundleIds' must be an array of valid bundle IDs" }
  }
  const centralReceipt = decodeCheckReceipt(body.centralReceipt)
  if (Option.isNone(centralReceipt)) return { ok: false, error: "Field 'centralReceipt' must be a valid receipt" }
  return {
    ok: true,
    value: {
      sha: body.sha,
      expectedMainSha: isString(body.expectedMainSha) ? body.expectedMainSha : undefined,
      domain: body.domain,
      bundleIds: [...bundleIds.value],
      centralReceipt: centralReceipt.value,
    },
  }
}

function parseQuarantineRequest(body: JsonObject): ParseResult<QuarantineRequest> {
  if (!isString(body.reason)) return { ok: false, error: "Field 'reason' must be a string" }
  if (!isString(body.failingCheckName)) return { ok: false, error: "Field 'failingCheckName' must be a string" }
  if (!isString(body.revertSha) || !HEX_SHA_RE.test(body.revertSha)) {
    return { ok: false, error: "Field 'revertSha' must be a 40-char lowercase hex SHA" }
  }
  return {
    ok: true,
    value: {
      reason: body.reason,
      failingCheckName: body.failingCheckName,
      revertSha: body.revertSha,
    },
  }
}

function parseChatBundleInput(body: JsonObject): ParseResult<ChatBundleInput> {
  if (!isString(body.sessionId)) return { ok: false, error: "Field 'sessionId' must be a string" }
  if (!isString(body.agent)) return { ok: false, error: "Field 'agent' must be a string" }
  if (!isString(body.intent)) return { ok: false, error: "Field 'intent' must be a string" }
  const turns = decodeChatTurns(body.turns)
  if (Option.isNone(turns)) return { ok: false, error: "Field 'turns' must be an array of ChatTurn objects" }
  const entityMap = decodeEntityAttributions(body.entityMap)
  if (Option.isNone(entityMap)) {
    return { ok: false, error: "Field 'entityMap' must be an array of EntityAttribution objects" }
  }
  return {
    ok: true,
    value: {
      sessionId: body.sessionId,
      agent: body.agent,
      intent: body.intent,
      turns: [...turns.value],
      entityMap: [...entityMap.value],
    },
  }
}

function parseMergePlanRequest(body: JsonObject): ParseResult<MergePlanRequest> {
  if (!isString(body.reason)) return { ok: false, error: "Field 'reason' must be a string" }
  if (body.context !== undefined && !isString(body.context)) {
    return { ok: false, error: "Field 'context' must be a string" }
  }
  if (body.mainCommits !== undefined && (!isJsonArray(body.mainCommits) || !body.mainCommits.every(isString))) {
    return { ok: false, error: "Field 'mainCommits' must be an array of strings" }
  }
  if (!isJsonArray(body.conflicts)) return { ok: false, error: "Field 'conflicts' must be an array" }

  const conflicts: MergeConflict[] = []
  for (const item of body.conflicts) {
    if (!isPlainObject(item)) return { ok: false, error: "Each entry in 'conflicts' must be an object" }
    if (!isString(item.file)) return { ok: false, error: "Conflict field 'file' must be a string" }
    if (!isString(item.entityName)) return { ok: false, error: "Conflict field 'entityName' must be a string" }
    if (!isString(item.baseBody)) return { ok: false, error: "Conflict field 'baseBody' must be a string" }
    if (!isString(item.mainBody)) return { ok: false, error: "Conflict field 'mainBody' must be a string" }
    if (!isString(item.changeBody)) return { ok: false, error: "Conflict field 'changeBody' must be a string" }
    conflicts.push({
      file: item.file,
      entityName: item.entityName,
      baseBody: item.baseBody,
      mainBody: item.mainBody,
      changeBody: item.changeBody,
    })
  }

  return {
    ok: true,
    value: {
      reason: body.reason,
      context: body.context,
      mainCommits: body.mainCommits,
      conflicts,
    },
  }
}

function parseBisectRequest(body: JsonObject): ParseResult<BisectRequest> {
  const bundleIds = decodeStringArray(body.bundleIds)
  if (Option.isNone(bundleIds) || bundleIds.value.length === 0) {
    return { ok: false, error: "Field 'bundleIds' must be a non-empty array" }
  }
  const observations = decodeBisectObservations(body.observations)
  if (Option.isNone(observations)) {
    return { ok: false, error: "Field 'observations' must be an array of BisectObservation objects" }
  }
  const n = bundleIds.value.length
  for (const obs of observations.value) {
    if (!Number.isInteger(obs.prefixEndIndex) || obs.prefixEndIndex < 0 || obs.prefixEndIndex >= n) {
      return { ok: false, error: `Field 'prefixEndIndex' must be an integer in [0, ${n - 1}]` }
    }
  }
  if (body.confidenceThreshold !== undefined) {
    if (
      !isNumber(body.confidenceThreshold) ||
      !Number.isFinite(body.confidenceThreshold) ||
      body.confidenceThreshold <= 0 ||
      body.confidenceThreshold > 1
    ) {
      return { ok: false, error: "Field 'confidenceThreshold' must be a number in (0, 1]" }
    }
  }
  return {
    ok: true,
    value: {
      bundleIds: [...bundleIds.value],
      observations: [...observations.value],
      confidenceThreshold: isNumber(body.confidenceThreshold) ? body.confidenceThreshold : undefined,
    },
  }
}
