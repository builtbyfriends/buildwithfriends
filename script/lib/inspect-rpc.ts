import { existsSync } from "node:fs"
import { asString, isJsonObject, parseJsonObject } from "../agent/json.ts"
import type { JsonObject } from "../agent/json.ts"

/** Send one JSON-RPC 2.0 request to a desktop `--inspect-socket` Unix socket. */
export async function sendInspectRpc(
  socketPath: string,
  method: string,
  params: JsonObject = {},
  timeoutMs = 10_000,
): Promise<JsonObject> {
  if (!existsSync(socketPath)) {
    throw new Error(`Inspect socket not found: ${socketPath}`)
  }
  return new Promise((resolve, reject) => {
    let buf = ""
    const timer = setTimeout(() => reject(new Error(`Inspect RPC "${method}" timed out`)), timeoutMs)
    Bun.connect({
      unix: socketPath,
      socket: {
        open(sock) {
          sock.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })}\n`)
        },
        data(sock, chunk) {
          buf += new TextDecoder().decode(chunk)
          const idx = buf.indexOf("\n")
          if (idx === -1) return
          clearTimeout(timer)
          sock.end()
          const msg = parseJsonObject(buf.slice(0, idx))
          if (isJsonObject(msg.error)) {
            reject(new Error(asString(msg.error.message, `RPC ${method} failed`)))
          } else {
            resolve(isJsonObject(msg.result) ? msg.result : {})
          }
        },
        error(_, err) {
          clearTimeout(timer)
          reject(new Error(`Socket error: ${err.message}`))
        },
      },
    }).catch((err: unknown) => {
      clearTimeout(timer)
      reject(new Error(`Socket connect failed: ${String(err)}`))
    })
  })
}
