import { DurableObject } from "cloudflare:workers"
import { BraidGateCore } from "./braid-gate-core.js"
import { handleBraidGateRequest } from "./braid-gate-router.js"
import type { BraidGateEnv } from "./types.js"

export class BraidGateDO extends DurableObject<BraidGateEnv> {
  private readonly core: BraidGateCore

  constructor(ctx: DurableObjectState, env: BraidGateEnv) {
    super(ctx, env)
    this.core = new BraidGateCore(
      {
        exec: (query, ...bindings) => ctx.storage.sql.exec(query, ...bindings),
        transactionSync: (fn) => ctx.storage.transactionSync(fn),
      },
      env,
      () => ctx.getWebSockets("watch").map((ws) => ({ send: (msg) => ws.send(msg) })),
      async (delayMs) => {
        const current = await ctx.storage.getAlarm()
        const target = Date.now() + delayMs
        if (current === null || current > target) {
          await ctx.storage.setAlarm(target)
        }
      },
      () => ctx.getWebSockets("releases").map((ws) => ({ send: (msg) => ws.send(msg) })),
    )
  }

  override async alarm(): Promise<void> {
    await this.core.tick()
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)

    if (url.pathname === "/watch" && request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair()
      const client = pair[0]
      const server = pair[1]
      this.ctx.acceptWebSocket(server, ["watch"])
      return new Response(null, { status: 101, webSocket: client })
    }

    if (url.pathname === "/releases/watch" && request.headers.get("Upgrade") === "websocket") {
      const pair = new WebSocketPair()
      const client = pair[0]
      const server = pair[1]
      this.ctx.acceptWebSocket(server, ["releases"])
      return new Response(null, { status: 101, webSocket: client })
    }

    return handleBraidGateRequest(this.core, request)
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
    if (message === "ping") ws.send("pong")
  }
}
