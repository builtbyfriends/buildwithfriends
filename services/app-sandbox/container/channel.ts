import { resolveConfinedPath } from "./daemon.js"
import { appHealth, appScreen } from "./screen.js"
import type { Act, View } from "./screen.js"
import { channelWork, isWorkRefused } from "./work.js"

// Zero external npm imports, as in the daemon.

const PORT = 5173
const LEAST = 240
const MOST = 2400

/**
 * What the channel's page shows of its sandbox: the changes of each answer, the state of the app and the app's screen.
 * Callers name the directory the agent works in and the member who asks in headers.
 */
export function channelRoutes(root: string, env: Record<string, string | undefined>) {
  const work = channelWork(root, env)
  const screen = appScreen(env, () => PORT)

  const answer = async (request: Request, action: string): Promise<Response> => {
    const directory = resolveConfinedPath(root, request.headers.get("x-bwf-directory") ?? root)
    if (!directory) return json(400, { message: "That directory is outside the sandbox." })
    const query = new URL(request.url).searchParams
    const viewer = request.headers.get("x-bwf-user-id") ?? ""

    if (request.method === "GET") {
      if (action === "state") {
        const [state, health] = await Promise.all([work.state(directory), appHealth(PORT)])
        const trouble = health.state === "open" ? screen.trouble() : undefined
        const app = trouble ? { state: "broken", error: trouble } : health
        // Its own files by their place in the repository, as people know them.
        const error = app.error?.replaceAll(`${"root" in state ? state.root : directory}/`, "")
        return json(200, { ...state, app: { ...app, error } })
      }
      if (action === "changes") return json(200, { data: await work.patches(directory, query.get("id") ?? "") })
      if (action === "file") return sent(await work.root(directory), query.get("path") ?? "")
      if (action !== "screen") return json(404, { message: "Unknown." })
      if ((await fetch(`http://127.0.0.1:${PORT}`).catch(() => undefined)) === undefined) {
        return json(409, { reason: "off", message: "The app is not running." })
      }
      const shown = await screen.look(viewer, viewIn(query), Number(query.get("after") ?? 0))
      return new Response(shown.picture ?? "none", {
        headers: {
          "content-type": shown.picture ? "image/jpeg" : "text/plain",
          "x-screen-seq": String(shown.seq),
          "x-screen-path": shown.path,
          "x-screen-error": encodeURIComponent(shown.error ?? ""),
        },
      })
    }

    const raw: unknown = await request.json()
    if (action === "begin") await work.begin(directory, stringField(raw, "id"))
    else if (action === "end") await work.end(directory)
    else if (action === "undo") await work.undo(directory, stringField(raw, "id"), viewer)
    else if (action === "restore") await work.undo(directory, stringField(raw, "id"), undefined)
    else if (action === "push") {
      await work.push(directory, {
        message: stringField(raw, "message"),
        name: stringField(raw, "name"),
        email: stringField(raw, "email"),
      })
    } else if (action === "instructions") await work.instruct(directory, stringField(raw, "text"))
    else if (action === "act") {
      const act = parseAct(raw)
      if (!act) return json(400, { message: "Invalid act payload." })
      await screen.act(viewer, act)
    } else return json(404, { message: "Unknown." })
    return json(200, { ok: true })
  }

  return (request: Request, action: string): Promise<Response> =>
    answer(request, action).catch((error: unknown) => {
      if (isWorkRefused(error)) return json(409, { reason: error.reason, message: error.message })
      console.error(`The channel's ${action} failed:`, error)
      return json(500, { message: error instanceof Error ? error.message : String(error) })
    })
}

/** A file of the channel as it is, such as a picture that the agent made. */
async function sent(root: string, name: string): Promise<Response> {
  const place = resolveConfinedPath(root, name)
  const file = place ? Bun.file(place) : undefined
  return file && (await file.exists()) ? new Response(file) : json(404, { message: "There is no such file." })
}

function viewIn(query: URLSearchParams): View {
  const size = (name: string, usual: number) =>
    Math.min(MOST, Math.max(LEAST, Math.round(Number(query.get(name)) || usual)))
  return {
    width: size("width", 390),
    height: size("height", 844),
    phone: query.get("phone") === "1",
    dark: query.get("dark") === "1",
  }
}

function json(status: number, body: unknown): Response {
  return Response.json(body, { status })
}

type JsonPrimitive = string | number | boolean | null
type JsonValue = JsonPrimitive | ReadonlyArray<JsonValue> | JsonObject
type JsonObject = { readonly [key: string]: JsonValue | undefined }

function isJsonObject(value: unknown): value is JsonObject {
  return Object.prototype.toString.call(value) === "[object Object]"
}

function stringField(value: unknown, key: string): string {
  if (!isJsonObject(value)) return ""
  const field = value[key]
  return typeof field === "string" ? field : ""
}

function numberField(value: JsonObject, key: string): number | undefined {
  const field = value[key]
  return typeof field === "number" ? field : undefined
}

function parseAct(value: unknown): Act | undefined {
  if (!isJsonObject(value)) return undefined
  const type = value.type
  if (type === "reload") return { type: "reload" }
  if (type === "click") {
    const x = numberField(value, "x")
    const y = numberField(value, "y")
    return x !== undefined && y !== undefined ? { type: "click", x, y } : undefined
  }
  if (type === "scroll") {
    const x = numberField(value, "x")
    const y = numberField(value, "y")
    const dx = numberField(value, "dx")
    const dy = numberField(value, "dy")
    return x !== undefined && y !== undefined && dx !== undefined && dy !== undefined
      ? { type: "scroll", x, y, dx, dy }
      : undefined
  }
  if (type === "text") {
    return typeof value.text === "string" ? { type: "text", text: value.text } : undefined
  }
  if (type === "key") {
    return typeof value.key === "string" ? { type: "key", key: value.key } : undefined
  }
  if (type === "go") {
    return typeof value.path === "string" ? { type: "go", path: value.path } : undefined
  }
  return undefined
}
