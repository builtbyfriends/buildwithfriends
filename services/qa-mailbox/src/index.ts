import type { DurableObjectNamespace, ForwardableEmailMessage } from "@cloudflare/workers-types"

const ALLOWED_RECIPIENT = /^qa-[a-z0-9._-]+@bwf\.chat$/i
const MESSAGE_TTL_MS = 15 * 60 * 1000
const MAX_STORED_BODY = 8192

export interface QaMailboxEnv {
  readonly MAILBOX: DurableObjectNamespace
  readonly QA_MAILBOX_TOKEN: string
}

interface StoredMessage {
  readonly id: string
  readonly email: string
  readonly from: string
  readonly subject: string
  readonly code: string | null
  readonly receivedAt: number
  readonly snippet: string
}

type SqlValue = ArrayBuffer | string | number | null

interface SqlStorageLike {
  exec(
    query: string,
    ...bindings: ReadonlyArray<unknown>
  ): {
    toArray(): Array<Record<string, SqlValue>>
  }
}

async function readStreamToBytes(stream: ForwardableEmailMessage["raw"]): Promise<Uint8Array> {
  const reader = stream.getReader()
  const chunks: Array<Uint8Array> = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const combined = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    combined.set(chunk, offset)
    offset += chunk.byteLength
  }
  return combined
}

interface MailboxDOState {
  readonly storage: {
    readonly sql: SqlStorageLike
    setAlarm(at: number): Promise<void>
    deleteAll(): Promise<void>
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const enc = new TextEncoder()
  const ab = enc.encode(a)
  const bb = enc.encode(b)
  if (ab.length !== bb.length) return false
  let diff = 0
  for (let i = 0; i < ab.length; i++) diff |= ab[i] ^ bb[i]
  return diff === 0
}

function extractSixDigitCode(subject: string, rawText: string): string | null {
  const fromSubject = subject.match(/\b(\d{6})\b/)
  if (fromSubject) return fromSubject[1]
  // Strip HTML tags and look in body after MIME headers.
  const bodyStart = rawText.search(/\r?\n\r?\n/)
  const body = bodyStart >= 0 ? rawText.slice(bodyStart) : rawText
  // Decode quoted-printable soft line breaks if present.
  const normalized = body.replaceAll(/=\r?\n/g, "").replaceAll(/<[^>]+>/g, " ")
  const fromBody = normalized.match(/\b(\d{6})\b/)
  return fromBody ? fromBody[1] : null
}

export class MailboxDO {
  readonly ctx: MailboxDOState

  constructor(ctx: MailboxDOState) {
    this.ctx = ctx
  }

  private migrate() {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL,
        sender TEXT NOT NULL,
        subject TEXT NOT NULL,
        code TEXT,
        received_at INTEGER NOT NULL,
        snippet TEXT NOT NULL
      )
    `)
    this.ctx.storage.sql.exec(`CREATE INDEX IF NOT EXISTS messages_received_at_idx ON messages (received_at DESC)`)
  }

  async fetch(request: Request): Promise<Response> {
    this.migrate()
    const url = new URL(request.url)
    const now = Date.now()
    const cutoff = now - MESSAGE_TTL_MS
    this.ctx.storage.sql.exec("DELETE FROM messages WHERE received_at < ?", cutoff)

    if (request.method === "POST" && url.pathname === "/store") {
      const msg = await request.json<StoredMessage>()
      this.ctx.storage.sql.exec(
        `INSERT OR REPLACE INTO messages (id, email, sender, subject, code, received_at, snippet)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        msg.id,
        msg.email,
        msg.from,
        msg.subject,
        msg.code,
        msg.receivedAt,
        msg.snippet,
      )
      await this.ctx.storage.setAlarm(now + MESSAGE_TTL_MS)
      return Response.json({ ok: true })
    }

    if (request.method === "GET" && url.pathname === "/messages") {
      const after = Number(url.searchParams.get("after") ?? "0") || 0
      const rows = this.ctx.storage.sql
        .exec(
          "SELECT id, email, sender, subject, code, received_at, snippet FROM messages WHERE received_at >= ? ORDER BY received_at DESC LIMIT 20",
          after,
        )
        .toArray()
      return Response.json({
        messages: rows.map((r) => ({
          id: r.id,
          email: r.email,
          from: r.sender,
          subject: r.subject,
          code: r.code,
          receivedAt: r.received_at,
          snippet: r.snippet,
        })),
      })
    }

    return Response.json({ error: "not_found" }, { status: 404 })
  }

  alarm(): Promise<void> {
    return this.ctx.storage.deleteAll()
  }
}

export default {
  async email(message: ForwardableEmailMessage, env: QaMailboxEnv): Promise<void> {
    const recipient = message.to.trim().toLowerCase()
    if (!ALLOWED_RECIPIENT.test(recipient)) {
      message.setReject("Unknown recipient")
      return
    }
    const rawBytes = await readStreamToBytes(message.raw)
    const rawText = new TextDecoder("utf-8", { fatal: false }).decode(rawBytes)
    const subject = message.headers.get("subject") ?? ""
    const code = extractSixDigitCode(subject, rawText)
    const payload: StoredMessage = {
      id: message.headers.get("message-id") ?? crypto.randomUUID(),
      email: recipient,
      from: message.from,
      subject,
      code,
      receivedAt: Date.now(),
      snippet: rawText.slice(0, MAX_STORED_BODY),
    }
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(recipient))
    await stub.fetch("https://mailbox/store", {
      method: "POST",
      body: JSON.stringify(payload),
    })
  },

  async fetch(request: Request, env: QaMailboxEnv): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health") {
      return Response.json({ ok: true })
    }

    const token = env.QA_MAILBOX_TOKEN
    const auth = request.headers.get("authorization") ?? ""
    const provided = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    if (!token || !provided || !constantTimeEqual(provided, token)) {
      return Response.json({ error: "unauthorized" }, { status: 401 })
    }

    const email = (url.searchParams.get("email") ?? "").trim().toLowerCase()
    if (!ALLOWED_RECIPIENT.test(email)) {
      return Response.json({ error: "invalid_email", expected: "qa-*@bwf.chat" }, { status: 400 })
    }

    const after = url.searchParams.get("after") ?? "0"
    const stub = env.MAILBOX.get(env.MAILBOX.idFromName(email))
    const res = await stub.fetch(`https://mailbox/messages?after=${encodeURIComponent(after)}`)
    const data = await res.json<{ readonly messages: ReadonlyArray<StoredMessage> }>()

    if (url.pathname === "/code") {
      const latest = data.messages.find((m) => m.code !== null)
      if (!latest) return Response.json({ found: false, email }, { status: 404 })
      return Response.json({
        found: true,
        email,
        code: latest.code,
        subject: latest.subject,
        from: latest.from,
        receivedAt: latest.receivedAt,
      })
    }

    if (url.pathname === "/messages") {
      return Response.json({ email, messages: data.messages })
    }

    return Response.json({ error: "not_found" }, { status: 404 })
  },
}
