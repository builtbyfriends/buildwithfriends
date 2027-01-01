import type { SocialEngine } from "@bwf/core/social/engine"
import { Option, Schema } from "effect"
import { EmailCode } from "./email-code.js"

interface DurableObjectContext {
  readonly storage: {
    readonly sql: SocialEngine.SqlStorageAdapter
    setAlarm(at: number): Promise<void>
    deleteAll(): Promise<void>
  }
}

export interface EmailCodeId {
  toString(): string
}

export interface EmailCodeNamespace {
  idFromName(name: string): EmailCodeId
  get(id: EmailCodeId): { fetch(request: Request): Promise<Response> }
}

const Command = Schema.Union([
  Schema.Struct({ type: Schema.Literal("take"), limit: Schema.Number }),
  Schema.Struct({ type: Schema.Literal("create") }),
  Schema.Struct({ type: Schema.Literal("check"), id: Schema.String, code: Schema.String }),
])
type Command = typeof Command.Type
const decodeCommand = Schema.decodeUnknownOption(Schema.fromJsonString(Command))

/**
 * One per email address and one per network address. A Durable Object runs one call at a time, so
 * guesses sent in parallel are still counted one by one, which KV could not promise.
 */
export class EmailCodeDO {
  readonly ctx: DurableObjectContext

  constructor(ctx: DurableObjectContext) {
    this.ctx = ctx
  }

  async fetch(request: Request): Promise<Response> {
    const command = decodeCommand(await request.text())
    if (Option.isNone(command)) return Response.json({ message: "Invalid email code command." }, { status: 400 })
    const now = Date.now()
    // Every call, not only the first: the alarm drops the tables while the object may stay in memory.
    EmailCode.migrate(this.ctx.storage.sql)
    const result = run(this.ctx.storage.sql, command.value, now)
    await this.ctx.storage.setAlarm(now + EmailCode.SEND_WINDOW)
    return Response.json({ result })
  }

  /** An hour after the last call nothing here counts any more. */
  alarm(): Promise<void> {
    return this.ctx.storage.deleteAll()
  }
}

function run(sql: SocialEngine.SqlStorageAdapter, command: Command, now: number) {
  if (command.type === "take") return EmailCode.takeSend(sql, command.limit, now)
  if (command.type === "create") return EmailCode.create(sql, now)
  return EmailCode.check(sql, command, now)
}

export function emailCodes(namespace: EmailCodeNamespace) {
  const call = async <Result>(name: string, command: Command): Promise<Result> => {
    const response = await namespace
      .get(namespace.idFromName(name))
      .fetch(new Request("https://email-code/", { method: "POST", body: JSON.stringify(command) }))
    if (!response.ok) throw new Error(`Email code object answered ${response.status}.`)
    const body = await response.json<{ readonly result: Result }>()
    return body.result
  }
  return {
    take: (name: string, limit: number) => call<boolean>(name, { type: "take", limit }),
    create: (email: string) => call<EmailCode.Issued>(`email:${email}`, { type: "create" }),
    check: (email: string, guess: EmailCode.Issued) =>
      call<EmailCode.Verdict>(`email:${email}`, { type: "check", id: guess.id, code: guess.code }),
  }
}
