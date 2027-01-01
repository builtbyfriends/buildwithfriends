import { mkdir } from "node:fs/promises"
import path from "node:path"
import { SeededRng, malformedWsFrame } from "./prng.ts"
import type { ProxyStats } from "./types.ts"

export interface ChaosProxyOptions {
  readonly upstreamUrl: string
  readonly seed: number
  readonly faultRate: number
  readonly tlsDir?: string
  readonly onFault?: (fault: string, target: string) => void
}

export interface ChaosProxyHandle {
  readonly url: string
  readonly port: number
  readonly caCertPath?: string
  readonly stats: ProxyStats
  setFaultRate: (rate: number) => void
  stop: () => void
}

interface WsProxyData {
  readonly upstreamUrl: string
  readonly upgradeHeaders: Record<string, string>
  readonly id: number
  upstream?: WebSocket
  pendingToUpstream: Array<string>
  closed: boolean
}

const YUAN_ERROR_STATUSES: ReadonlyArray<readonly [number, string]> = [
  [429, "Too Many Requests (chaos injected)"],
  [500, "Internal Server Error (chaos injected)"],
  [502, "Bad Gateway (chaos injected)"],
  [503, "Service Unavailable (chaos injected)"],
  [504, "Gateway Timeout (chaos injected)"],
]

async function createLocalhostTls(dir: string): Promise<{ keyPath: string; certPath: string }> {
  await mkdir(dir, { recursive: true })
  const keyPath = path.join(dir, "chaos-tls.key")
  const certPath = path.join(dir, "chaos-tls.crt")
  const proc = Bun.spawn(
    [
      "openssl",
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "7",
      "-subj",
      "/CN=localhost",
      "-addext",
      "subjectAltName=DNS:localhost,IP:127.0.0.1",
      "-addext",
      "basicConstraints=critical,CA:FALSE",
      "-keyout",
      keyPath,
      "-out",
      certPath,
    ],
    { stdout: "ignore", stderr: "ignore" },
  )
  const code = await proc.exited
  if (code !== 0) throw new Error(`openssl failed generating localhost TLS cert (code=${code})`)
  return { keyPath, certPath }
}

/**
 * In-process HTTP/HTTPS + WebSocket chaos fault proxy (Toxiproxy-style + Yuan single-fault injector).
 * Serves over HTTPS (`https://localhost:<port>`) when `tlsDir` is provided so native Blood desktop
 * live WebSockets (`live.blood` requires `https://`) connect cleanly with full TLS.
 */
export async function startChaosProxy(options: ChaosProxyOptions): Promise<ChaosProxyHandle> {
  const upstreamBase = options.upstreamUrl.replace(/\/+$/u, "")
  const rng = new SeededRng(options.seed ^ 0x51a7c0de)
  let faultRate = options.faultRate
  let nextWsId = 1

  let tlsConfig: { key: ReturnType<typeof Bun.file>; cert: ReturnType<typeof Bun.file> } | undefined
  let caCertPath: string | undefined
  if (options.tlsDir) {
    const generated = await createLocalhostTls(options.tlsDir)
    caCertPath = generated.certPath
    tlsConfig = { key: Bun.file(generated.keyPath), cert: Bun.file(generated.certPath) }
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  }

  const stats: ProxyStats = {
    httpRequests: 0,
    httpFaultsInjected: 0,
    wsConnections: 0,
    wsFramesIn: 0,
    wsFramesOut: 0,
    wsFramesDropped: 0,
    wsFramesDelayed: 0,
    wsFramesCorrupted: 0,
    wsForcedCloses: 0,
  }

  const recordFault = (fault: string, target: string) => {
    options.onFault?.(fault, target)
  }

  const server = Bun.serve<WsProxyData>({
    hostname: "127.0.0.1",
    port: 0,
    ...(tlsConfig ? { tls: tlsConfig } : null),
    async fetch(req, srv) {
      const incoming = new URL(req.url)
      const isUpgrade = req.headers.get("upgrade")?.toLowerCase() === "websocket"

      if (isUpgrade) {
        const wsUpstreamBase = upstreamBase.replace(/^https:/u, "wss:").replace(/^http:/u, "ws:")
        const targetWsUrl = `${wsUpstreamBase}${incoming.pathname}${incoming.search}`
        if (rng.chance(faultRate * 0.12)) {
          stats.httpFaultsInjected += 1
          recordFault("ws.upgrade-503", incoming.pathname)
          return new Response("Chaos WS upgrade rejected", { status: 503 })
        }
        const upgradeHeaders: Record<string, string> = {}
        const authHeader = req.headers.get("authorization")
        const cookieHeader = req.headers.get("cookie")
        const protoHeader = req.headers.get("sec-websocket-protocol")
        if (authHeader) upgradeHeaders.authorization = authHeader
        if (cookieHeader) upgradeHeaders.cookie = cookieHeader
        if (protoHeader) upgradeHeaders["sec-websocket-protocol"] = protoHeader

        const upgraded = srv.upgrade(req, {
          data: {
            upstreamUrl: targetWsUrl,
            upgradeHeaders,
            id: nextWsId++,
            pendingToUpstream: [],
            closed: false,
          },
        })
        if (upgraded) return undefined
        return new Response("WebSocket upgrade failed", { status: 400 })
      }

      stats.httpRequests += 1
      const targetHttpUrl = `${upstreamBase}${incoming.pathname}${incoming.search}`

      if (faultRate > 0 && rng.chance(faultRate)) {
        const faultKind = rng.weighted([
          [40, "jitter"],
          [35, "yuan-status"],
          [15, "corrupt-json"],
          [10, "empty-502"],
        ])

        if (faultKind === "jitter") {
          const delayMs = rng.int(15, 220)
          stats.httpFaultsInjected += 1
          recordFault(`http.jitter(${delayMs}ms)`, `${req.method} ${incoming.pathname}`)
          await Bun.sleep(delayMs)
        }

        if (faultKind === "yuan-status") {
          const [status, msg] = rng.pick(YUAN_ERROR_STATUSES)
          stats.httpFaultsInjected += 1
          recordFault(`http.status(${status})`, `${req.method} ${incoming.pathname}`)
          return new Response(JSON.stringify({ _tag: "ChaosInjectedError", message: msg }), {
            status,
            headers: { "content-type": "application/json", "x-bwf-chaos-fault": String(status) },
          })
        }

        if (faultKind === "corrupt-json") {
          stats.httpFaultsInjected += 1
          recordFault("http.corrupt-body", `${req.method} ${incoming.pathname}`)
          return new Response('{"truncated": true, "bad', {
            status: 200,
            headers: { "content-type": "application/json", "x-bwf-chaos-fault": "corrupt-json" },
          })
        }

        if (faultKind === "empty-502") {
          stats.httpFaultsInjected += 1
          recordFault("http.empty-502", `${req.method} ${incoming.pathname}`)
          return new Response("", { status: 502, headers: { "x-bwf-chaos-fault": "empty-502" } })
        }
      }

      const headers = new Headers(req.headers)
      headers.delete("host")
      const hasBody = req.method !== "GET" && req.method !== "HEAD"
      const body = hasBody ? await req.arrayBuffer() : undefined

      const upstreamRes = await fetch(targetHttpUrl, {
        method: req.method,
        headers,
        body,
      })

      const resHeaders = new Headers(upstreamRes.headers)
      resHeaders.delete("content-encoding")
      resHeaders.delete("content-length")
      return new Response(upstreamRes.body, {
        status: upstreamRes.status,
        statusText: upstreamRes.statusText,
        headers: resHeaders,
      })
    },
    websocket: {
      open(clientWs) {
        stats.wsConnections += 1
        const data = clientWs.data
        const hasHeaders = Object.keys(data.upgradeHeaders).length > 0
        const upstream = hasHeaders
          ? new WebSocket(data.upstreamUrl, { headers: data.upgradeHeaders })
          : new WebSocket(data.upstreamUrl)
        data.upstream = upstream

        upstream.addEventListener("open", () => {
          for (const queued of data.pendingToUpstream) {
            upstream.send(queued)
          }
          data.pendingToUpstream = []
        })

        upstream.addEventListener("message", (event) => {
          if (data.closed) return
          stats.wsFramesOut += 1
          const payload = typeof event.data === "string" ? event.data : String(event.data)

          if (faultRate > 0 && rng.chance(faultRate * 0.25)) {
            const wsFault = rng.weighted([
              [45, "delay"],
              [25, "drop"],
              [15, "corrupt"],
              [15, "close"],
            ])
            if (wsFault === "drop") {
              stats.wsFramesDropped += 1
              recordFault("ws.out.drop", `ws#${data.id}`)
              return
            }
            if (wsFault === "delay") {
              const delayMs = rng.int(20, 260)
              stats.wsFramesDelayed += 1
              recordFault(`ws.out.delay(${delayMs}ms)`, `ws#${data.id}`)
              setTimeout(() => {
                if (!data.closed) clientWs.send(payload)
              }, delayMs)
              return
            }
            if (wsFault === "corrupt") {
              stats.wsFramesCorrupted += 1
              recordFault("ws.out.corrupt", `ws#${data.id}`)
              clientWs.send(malformedWsFrame(rng))
              return
            }
            if (wsFault === "close") {
              stats.wsForcedCloses += 1
              recordFault("ws.forced-close", `ws#${data.id}`)
              data.closed = true
              clientWs.close(1011, "chaos-disconnect")
              upstream.close(1000, "chaos-disconnect")
              return
            }
          }

          clientWs.send(payload)
        })

        upstream.addEventListener("close", (event) => {
          if (data.closed) return
          data.closed = true
          clientWs.close(event.code || 1000, event.reason)
        })

        upstream.addEventListener("error", () => {
          if (data.closed) return
          data.closed = true
          clientWs.close(1011, "upstream-error")
        })
      },
      message(clientWs, message) {
        const data = clientWs.data
        if (data.closed) return
        stats.wsFramesIn += 1
        const payload = typeof message === "string" ? message : new TextDecoder().decode(message)

        const sendUpstream = (frame: string) => {
          if (data.closed) return
          if (data.upstream && data.upstream.readyState === WebSocket.OPEN) {
            data.upstream.send(frame)
            return
          }
          data.pendingToUpstream.push(frame)
        }

        if (faultRate > 0 && rng.chance(faultRate * 0.2)) {
          const inFault = rng.weighted([
            [50, "delay"],
            [30, "drop"],
            [20, "duplicate"],
          ])
          if (inFault === "drop") {
            stats.wsFramesDropped += 1
            recordFault("ws.in.drop", `ws#${data.id}`)
            return
          }
          if (inFault === "delay") {
            const delayMs = rng.int(15, 220)
            stats.wsFramesDelayed += 1
            recordFault(`ws.in.delay(${delayMs}ms)`, `ws#${data.id}`)
            setTimeout(() => sendUpstream(payload), delayMs)
            return
          }
          if (inFault === "duplicate") {
            stats.wsFramesDelayed += 1
            recordFault("ws.in.duplicate", `ws#${data.id}`)
            sendUpstream(payload)
            setTimeout(() => sendUpstream(payload), rng.int(5, 40))
            return
          }
        }

        sendUpstream(payload)
      },
      close(clientWs) {
        clientWs.data.closed = true
        if (clientWs.data.upstream && clientWs.data.upstream.readyState === WebSocket.OPEN) {
          clientWs.data.upstream.close(1000, "client-closed")
        }
      },
    },
  })

  const port = server.port ?? 0
  const protocol = tlsConfig ? "https" : "http"
  const host = tlsConfig ? "localhost" : "127.0.0.1"
  return {
    url: `${protocol}://${host}:${port}`,
    port,
    caCertPath,
    stats,
    setFaultRate(rate: number) {
      faultRate = rate
    },
    stop() {
      void server.stop(true)
    },
  }
}
