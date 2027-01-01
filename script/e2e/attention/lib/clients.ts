import type {
  AttentionItem,
  HttpResponse,
  HubEvent,
  HubWsFrame,
  McpJsonRpcRequest,
  McpJsonRpcResponse,
  MemoryFileRecord,
  MemoryGateRequest,
  MemoryGateResponse,
  OutboundActionResponse,
  UserHubStateResponse,
  ViewMode,
} from "./types.ts"

export type RawRequestBody = string | Uint8Array | ArrayBuffer | FormData | Blob

export type RequestOptions = {
  headers?: Record<string, string>
  body?: unknown
  rawBody?: RawRequestBody
  timeoutMs?: number
}

function isUnknownArray(value: unknown): value is readonly unknown[] {
  return Array.isArray(value)
}

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function isAttentionItem(value: unknown): value is AttentionItem {
  return (
    isObject(value) &&
    "id" in value &&
    typeof value.id === "string" &&
    "dedup_key" in value &&
    typeof value.dedup_key === "string" &&
    "title" in value &&
    typeof value.title === "string"
  )
}

function parseUserHubState(raw: unknown): UserHubStateResponse | null {
  if (!isObject(raw)) return null
  const epoch = "epoch" in raw && typeof raw.epoch === "string" ? raw.epoch : ""
  const seq = "seq" in raw && typeof raw.seq === "number" ? raw.seq : 0
  const tenants = "tenants" in raw && isUnknownArray(raw.tenants) ? [...raw.tenants] : []
  const invites = "invites" in raw && isUnknownArray(raw.invites) ? [...raw.invites] : []
  const attention = "attention" in raw && isUnknownArray(raw.attention) ? raw.attention.filter(isAttentionItem) : []
  return { epoch, seq, tenants, invites, attention }
}

function parseMemoryFiles(raw: unknown): MemoryFileRecord[] | null {
  if (!isUnknownArray(raw)) return null
  const out: MemoryFileRecord[] = []
  for (const item of raw) {
    if (
      isObject(item) &&
      "path" in item &&
      typeof item.path === "string" &&
      "content" in item &&
      typeof item.content === "string" &&
      "memoryType" in item &&
      typeof item.memoryType === "string" &&
      "version" in item &&
      typeof item.version === "number"
    ) {
      out.push({
        path: item.path,
        content: item.content,
        memoryType: item.memoryType,
        version: item.version,
        ...("updatedAt" in item && typeof item.updatedAt === "number" ? { updatedAt: item.updatedAt } : null),
      })
    }
  }
  return out
}

function parseOutboundAction(raw: unknown): OutboundActionResponse | null {
  if (!isObject(raw)) return null
  if (!("id" in raw) || typeof raw.id !== "string") return null
  const execute_at = "execute_at" in raw && typeof raw.execute_at === "number" ? raw.execute_at : 0
  const rawStatus = "status" in raw ? raw.status : undefined
  const status: OutboundActionResponse["status"] =
    rawStatus === "pending" || rawStatus === "executed" || rawStatus === "cancelled" ? rawStatus : "pending"
  const restored_draft =
    "restored_draft" in raw && (typeof raw.restored_draft === "string" || raw.restored_draft === null)
      ? raw.restored_draft
      : undefined
  return { id: raw.id, execute_at, status, restored_draft }
}

function parseTranscribeResponse(raw: unknown): { text: string; styled_draft?: string } | null {
  if (!isObject(raw) || !("text" in raw) || typeof raw.text !== "string") return null
  return {
    text: raw.text,
    ...("styled_draft" in raw && typeof raw.styled_draft === "string" ? { styled_draft: raw.styled_draft } : null),
  }
}

function parseMcpResponse(raw: unknown): McpJsonRpcResponse | null {
  if (!isObject(raw)) return null
  const id =
    "id" in raw && (typeof raw.id === "string" || typeof raw.id === "number" || raw.id === null) ? raw.id : null
  const rawErr = "error" in raw && isObject(raw.error) ? raw.error : undefined
  const error =
    rawErr &&
    "code" in rawErr &&
    typeof rawErr.code === "number" &&
    "message" in rawErr &&
    typeof rawErr.message === "string"
      ? { code: rawErr.code, message: rawErr.message, ...("data" in rawErr ? { data: rawErr.data } : null) }
      : undefined
  return {
    jsonrpc: "2.0",
    id,
    ...("result" in raw ? { result: raw.result } : null),
    ...(error ? { error } : null),
  }
}

function parseAttentionList(raw: unknown): AttentionItem[] | { items: AttentionItem[] } | null {
  if (isUnknownArray(raw)) return raw.filter(isAttentionItem)
  if (isObject(raw) && "items" in raw && isUnknownArray(raw.items)) {
    return { items: raw.items.filter(isAttentionItem) }
  }
  return null
}

function parseViewResponse(raw: unknown): { view: ViewMode } | null {
  if (!isObject(raw) || !("view" in raw)) return null
  if (raw.view === "inbox" || raw.view === "board" || raw.view === "digest") {
    return { view: raw.view }
  }
  return null
}

function parseMemoryGateResponse(raw: unknown): MemoryGateResponse | null {
  if (!isObject(raw) || !("admit" in raw) || typeof raw.admit !== "boolean") return null
  return {
    admit: raw.admit,
    queued_ms: "queued_ms" in raw && typeof raw.queued_ms === "number" ? raw.queued_ms : 0,
    ...("pressure" in raw && typeof raw.pressure === "string" ? { pressure: raw.pressure } : null),
    ...("fail_open" in raw && typeof raw.fail_open === "boolean" ? { fail_open: raw.fail_open } : null),
  }
}

function parseObject(raw: unknown): object | null {
  return isObject(raw) ? raw : null
}

function isHubEvent(value: unknown): value is HubEvent {
  return (
    isObject(value) &&
    "seq" in value &&
    typeof value.seq === "number" &&
    "id" in value &&
    typeof value.id === "string" &&
    "at" in value &&
    typeof value.at === "number" &&
    "payload" in value &&
    isObject(value.payload) &&
    "type" in value.payload &&
    typeof value.payload.type === "string"
  )
}

function parseHubWsFrame(text: string): HubWsFrame | null {
  if (!text) return null
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch {
    return null
  }
  if (!isObject(raw) || !("type" in raw) || typeof raw.type !== "string") return null
  if (raw.type === "pong") return { type: "pong" }
  if (
    raw.type === "hello" &&
    "epoch" in raw &&
    typeof raw.epoch === "string" &&
    "head" in raw &&
    typeof raw.head === "number"
  ) {
    return { type: "hello", epoch: raw.epoch, head: raw.head }
  }
  if (raw.type === "live" && "head" in raw && typeof raw.head === "number") {
    return { type: "live", head: raw.head }
  }
  if (
    raw.type === "resync" &&
    "epoch" in raw &&
    typeof raw.epoch === "string" &&
    "head" in raw &&
    typeof raw.head === "number"
  ) {
    return { type: "resync", epoch: raw.epoch, head: raw.head }
  }
  if (raw.type === "events" && "events" in raw && isUnknownArray(raw.events)) {
    return { type: "events", events: raw.events.filter(isHubEvent) }
  }
  return null
}

async function performFetch<T>(
  url: string,
  method: string,
  headers: Record<string, string>,
  parse: (raw: unknown) => T | null,
  options: RequestOptions = {},
): Promise<HttpResponse<T>> {
  const finalHeaders: Record<string, string> = { ...headers, ...(options.headers ?? {}) }
  let body: RawRequestBody | undefined = options.rawBody

  if (options.body !== undefined && body === undefined) {
    if (!finalHeaders["content-type"] && !finalHeaders["Content-Type"]) {
      finalHeaders["content-type"] = "application/json"
    }
    body = JSON.stringify(options.body)
  }

  const signal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
  const res = await fetch(url, { method, headers: finalHeaders, body, signal })
  const text = await res.text()
  let parsed: T | null = null
  if (text) {
    try {
      parsed = parse(JSON.parse(text))
    } catch {
      parsed = null
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    text,
    json: parsed,
  }
}

export class GatewayClient {
  readonly baseUrl: string
  readonly token: string | null

  constructor(baseUrl: string, token?: string | null) {
    this.baseUrl = baseUrl.replace(/\/+$/, "")
    this.token = token ?? null
  }

  withToken(token: string | null): GatewayClient {
    return new GatewayClient(this.baseUrl, token)
  }

  async request(method: string, routePath: string, options: RequestOptions = {}): Promise<HttpResponse<unknown>> {
    return this.requestParsed(method, routePath, (raw) => raw, options)
  }

  async requestParsed<T>(
    method: string,
    routePath: string,
    parse: (raw: unknown) => T | null,
    options: RequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const headers: Record<string, string> = {}
    if (this.token) {
      headers.authorization = `Bearer ${this.token}`
    }
    const normalizedPath = routePath.startsWith("/") ? routePath : `/${routePath}`
    return performFetch<T>(`${this.baseUrl}${normalizedPath}`, method, headers, parse, options)
  }

  getUserState(): Promise<HttpResponse<UserHubStateResponse>> {
    return this.requestParsed("GET", "/u/state", parseUserHubState)
  }

  getDecisions(tenantID: string, projectID: string): Promise<HttpResponse<unknown>> {
    return this.request(
      "GET",
      `/t/${encodeURIComponent(tenantID)}/social/projects/${encodeURIComponent(projectID)}/decisions`,
    )
  }

  answerDecision(
    tenantID: string,
    projectID: string,
    decisionID: string,
    optionID: string,
  ): Promise<HttpResponse<unknown>> {
    return this.request(
      "POST",
      `/t/${encodeURIComponent(tenantID)}/social/projects/${encodeURIComponent(projectID)}/decisions/${encodeURIComponent(decisionID)}/answer`,
      { body: { optionID } },
    )
  }

  getProjectMemory(tenantID: string, projectID: string): Promise<HttpResponse<MemoryFileRecord[]>> {
    return this.requestParsed(
      "GET",
      `/t/${encodeURIComponent(tenantID)}/social/projects/${encodeURIComponent(projectID)}/memory`,
      parseMemoryFiles,
    )
  }

  putProjectMemory(
    tenantID: string,
    projectID: string,
    body: { path: string; content: string; memoryType: string; expectedVersion: number },
  ): Promise<HttpResponse<unknown>> {
    return this.request(
      "PUT",
      `/t/${encodeURIComponent(tenantID)}/social/projects/${encodeURIComponent(projectID)}/memory`,
      { body },
    )
  }

  scheduleOutbound(tenantID: string, body: object): Promise<HttpResponse<OutboundActionResponse>> {
    return this.requestParsed("POST", `/t/${encodeURIComponent(tenantID)}/social/outbound`, parseOutboundAction, {
      body,
    })
  }

  cancelOutbound(tenantID: string, outboundID: string): Promise<HttpResponse<OutboundActionResponse>> {
    return this.requestParsed(
      "POST",
      `/t/${encodeURIComponent(tenantID)}/social/outbound/${encodeURIComponent(outboundID)}/cancel`,
      parseOutboundAction,
    )
  }

  handoffAttention(
    tenantID: string,
    attentionID: string,
    body: { target_user_id: string; draft_text?: string; note?: string },
  ): Promise<HttpResponse<unknown>> {
    return this.request(
      "POST",
      `/t/${encodeURIComponent(tenantID)}/social/attention/${encodeURIComponent(attentionID)}/handoff`,
      { body },
    )
  }

  putTriageConfig(body: object): Promise<HttpResponse<unknown>> {
    return this.request("PUT", "/api/triage/config", { body })
  }

  classifyTriage(body: object): Promise<HttpResponse<unknown>> {
    return this.request("POST", "/api/triage/classify", { body })
  }

  transcribeVoice(
    audio: Uint8Array | ArrayBuffer,
    options: { contentType?: string; headers?: Record<string, string>; timeoutMs?: number } = {},
  ): Promise<HttpResponse<{ text: string; styled_draft?: string }>> {
    const bytes = ArrayBuffer.isView(audio)
      ? new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength).slice()
      : new Uint8Array(audio)
    return this.requestParsed("POST", "/api/voice/transcribe", parseTranscribeResponse, {
      rawBody: bytes,
      headers: {
        "content-type": options.contentType ?? "application/octet-stream",
        ...(options.headers ?? {}),
      },
      timeoutMs: options.timeoutMs,
    })
  }

  mcpCall(method: string, params?: object, id: string | number = 1): Promise<HttpResponse<McpJsonRpcResponse>> {
    const rpc: McpJsonRpcRequest = {
      jsonrpc: "2.0",
      id,
      method,
      ...(params ? { params } : null),
    }
    return this.requestParsed("POST", "/api/mcp", parseMcpResponse, { body: rpc })
  }

  mcpListTools(id: string | number = 1): Promise<HttpResponse<McpJsonRpcResponse>> {
    return this.mcpCall("tools/list", undefined, id)
  }

  mcpCallTool(name: string, args: object, id: string | number = 1): Promise<HttpResponse<McpJsonRpcResponse>> {
    return this.mcpCall("tools/call", { name, arguments: args }, id)
  }
}

export type UserHubWsConnectOptions = {
  epoch?: string | null
  afterSeq?: number
  timeoutMs?: number
}

export class UserHubWsClient {
  readonly ws: WebSocket
  readonly frames: HubWsFrame[] = []
  readonly events: HubEvent[] = []
  readonly resyncs: HubWsFrame[] = []
  epoch = ""
  head = 0
  closed = false

  private readonly waiters: Array<() => void> = []

  private constructor(ws: WebSocket) {
    this.ws = ws
    ws.addEventListener("message", (event) => {
      const text = typeof event.data === "string" ? event.data : ""
      const parsed = parseHubWsFrame(text)
      if (!parsed) return
      this.frames.push(parsed)

      if (parsed.type === "hello") {
        this.epoch = parsed.epoch
        this.head = parsed.head
      }
      if (parsed.type === "events" && Array.isArray(parsed.events)) {
        for (const item of parsed.events) {
          this.events.push(item)
        }
      }
      if (parsed.type === "live") {
        this.head = parsed.head
      }
      if (parsed.type === "resync") {
        this.epoch = parsed.epoch
        this.head = parsed.head
        this.resyncs.push(parsed)
      }
      this.notifyWaiters()
    })

    ws.addEventListener("close", () => {
      this.closed = true
      this.notifyWaiters()
    })
  }

  static async connect(
    gatewayBaseUrl: string,
    token: string,
    options: UserHubWsConnectOptions = {},
  ): Promise<UserHubWsClient> {
    const timeoutMs = options.timeoutMs ?? 8000
    const wsBase = gatewayBaseUrl
      .replace(/^http:\/\//, "ws://")
      .replace(/^https:\/\//, "wss://")
      .replace(/\/+$/, "")
    const wsUrl = `${wsBase}/u/ws?auth_token=${encodeURIComponent(token)}`
    const ws = new WebSocket(wsUrl)
    const client = new UserHubWsClient(ws)

    try {
      await client.waitForFrame((frame) => frame.type === "hello", timeoutMs)
      const resumeEpoch = options.epoch === undefined ? client.epoch : options.epoch
      const resumeFrame =
        resumeEpoch === null
          ? { type: "resume", after: options.afterSeq ?? 0 }
          : { type: "resume", epoch: resumeEpoch, after: options.afterSeq ?? 0 }
      ws.send(JSON.stringify(resumeFrame))
      await client.waitForFrame((frame) => frame.type === "live" || frame.type === "resync", timeoutMs)
      return client
    } catch (error) {
      client.close()
      throw error
    }
  }

  async ping(timeoutMs = 5000): Promise<void> {
    const priorPongs = this.frames.filter((frame) => frame.type === "pong").length
    this.ws.send(JSON.stringify({ type: "ping" }))
    await this.waitForCondition(
      () => this.frames.filter((frame) => frame.type === "pong").length > priorPongs,
      timeoutMs,
      "Timed out waiting for pong frame",
    )
  }

  async waitForFrame(predicate: (frame: HubWsFrame) => boolean, timeoutMs = 8000): Promise<HubWsFrame> {
    await this.waitForCondition(
      () => this.frames.some(predicate),
      timeoutMs,
      "Timed out waiting for matching WebSocket frame",
    )
    const found = this.frames.find(predicate)
    if (!found) throw new Error("Matching WebSocket frame disappeared")
    return found
  }

  async waitForEvent(predicate: (event: HubEvent) => boolean, timeoutMs = 8000): Promise<HubEvent> {
    await this.waitForCondition(
      () => this.events.some(predicate),
      timeoutMs,
      "Timed out waiting for matching UserHub event",
    )
    const found = this.events.find(predicate)
    if (!found) throw new Error("Matching UserHub event disappeared")
    return found
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.ws.close()
  }

  private notifyWaiters(): void {
    const pending = this.waiters.splice(0, this.waiters.length)
    for (const resolve of pending) {
      resolve()
    }
  }

  private async waitForCondition(predicate: () => boolean, timeoutMs: number, message: string): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (!predicate()) {
      if (this.closed) {
        throw new Error(`${message} (WebSocket closed)`)
      }
      const remaining = deadline - Date.now()
      if (remaining <= 0) {
        throw new Error(`${message} after ${timeoutMs}ms`)
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), Math.min(remaining, 100))
        this.waiters.push(() => {
          clearTimeout(timer)
          resolve()
        })
      })
    }
  }
}

export class DaemonClient {
  readonly baseUrl: string

  constructor(baseUrl: string) {
    this.baseUrl = baseUrl.replace(/\/+$/, "")
  }

  request(method: string, routePath: string, options: RequestOptions = {}): Promise<HttpResponse<unknown>> {
    return this.requestParsed(method, routePath, (raw) => raw, options)
  }

  requestParsed<T>(
    method: string,
    routePath: string,
    parse: (raw: unknown) => T | null,
    options: RequestOptions = {},
  ): Promise<HttpResponse<T>> {
    const normalizedPath = routePath.startsWith("/") ? routePath : `/${routePath}`
    return performFetch<T>(`${this.baseUrl}${normalizedPath}`, method, {}, parse, options)
  }

  health(): Promise<HttpResponse<unknown>> {
    return this.request("GET", "/health")
  }

  syncStatus(): Promise<HttpResponse<object>> {
    return this.requestParsed("GET", "/sync/status", parseObject)
  }

  getAttention(query?: {
    bucket?: string
    source?: string
    include_hidden?: boolean
  }): Promise<HttpResponse<AttentionItem[] | { items: AttentionItem[] }>> {
    const params = new URLSearchParams()
    if (query?.bucket) params.set("bucket", query.bucket)
    if (query?.source) params.set("source", query.source)
    if (query?.include_hidden !== undefined) params.set("include_hidden", String(query.include_hidden))
    const suffix = params.toString() ? `?${params.toString()}` : ""
    return this.requestParsed("GET", `/sync/attention${suffix}`, parseAttentionList)
  }

  attentionAction(body: object): Promise<HttpResponse<unknown>> {
    return this.request("POST", "/sync/attention/action", { body })
  }

  reorderAttention(body: {
    id: string
    before_id?: string | null
    after_id?: string | null
  }): Promise<HttpResponse<unknown>> {
    return this.request("POST", "/sync/attention/reorder", { body })
  }

  revoke(body: object = {}): Promise<HttpResponse<unknown>> {
    return this.request("POST", "/sync/revoke", { body })
  }

  apply(body: object): Promise<HttpResponse<unknown>> {
    return this.request("POST", "/sync/apply", { body })
  }

  getViewPreference(): Promise<HttpResponse<{ view: ViewMode }>> {
    return this.requestParsed("GET", "/sync/preferences/view", parseViewResponse)
  }

  putViewPreference(view: ViewMode): Promise<HttpResponse<{ view: ViewMode }>> {
    return this.requestParsed("PUT", "/sync/preferences/view", parseViewResponse, { body: { view } })
  }

  cliProxyStatus(): Promise<HttpResponse<object>> {
    return this.requestParsed("GET", "/cli-proxy/status", parseObject)
  }

  cliProxyGate(payload: MemoryGateRequest, timeoutMs = 5000): Promise<HttpResponse<MemoryGateResponse>> {
    return this.requestParsed("POST", "/cli-proxy/gate", parseMemoryGateResponse, { body: payload, timeoutMs })
  }
}

export async function queryMemoryGateUnix(
  sockPath: string,
  payload: MemoryGateRequest,
  timeoutMs = 3000,
): Promise<HttpResponse<MemoryGateResponse>> {
  const res = await fetch("http://localhost/cli-proxy/gate", {
    unix: sockPath,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  })
  const text = await res.text()
  let parsed: MemoryGateResponse | null = null
  if (text) {
    try {
      parsed = parseMemoryGateResponse(JSON.parse(text))
    } catch {
      parsed = null
    }
  }
  return {
    status: res.status,
    ok: res.ok,
    headers: res.headers,
    text,
    json: parsed,
  }
}
