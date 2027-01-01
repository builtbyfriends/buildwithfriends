import { afterEach, describe, expect, test } from "bun:test"
import { handleFavicon, parseSafeTargetUrl } from "../src/favicon.js"

const originalFetch = globalThis.fetch
const originalCaches = (globalThis as { caches?: unknown }).caches

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalCaches === undefined) {
    delete (globalThis as { caches?: unknown }).caches
  } else {
    ;(globalThis as { caches?: unknown }).caches = originalCaches
  }
})

describe("favicon", () => {
  test("parseSafeTargetUrl rejects single-character TLDs and accepts normal domains", () => {
    expect(parseSafeTargetUrl("https://bwf.c")).toBeUndefined()
    expect(parseSafeTargetUrl("https://bwf.chat")?.hostname).toBe("bwf.chat")
    expect(parseSafeTargetUrl("https://x.ai")?.hostname).toBe("x.ai")
  })

  test("handleFavicon caches negative 404 lookups in edge cache", async () => {
    const store = new Map<string, Response>()
    const fakeCache = {
      match: async (req: Request) => store.get(req.url)?.clone(),
      put: async (req: Request, res: Response) => {
        store.set(req.url, res.clone())
      },
    }
    ;(globalThis as { caches?: unknown }).caches = { default: fakeCache }

    let upstreamCalls = 0
    globalThis.fetch = Object.assign(
      async () => {
        upstreamCalls += 1
        return new Response(null, { status: 404 })
      },
      { preconnect: originalFetch.preconnect },
    )

    const url = new URL("https://app.bwf.chat/api/favicon?url=https%3A%2F%2Fbwf.chat")
    const first = await handleFavicon(new Request(url), url)
    expect(first.status).toBe(404)
    expect(first.headers.get("x-bwf-cache")).toBe("MISS")
    const callsAfterFirst = upstreamCalls
    expect(callsAfterFirst).toBeGreaterThan(0)

    const second = await handleFavicon(new Request(url), url)
    expect(second.status).toBe(404)
    expect(second.headers.get("x-bwf-cache")).toBe("HIT")
    expect(upstreamCalls).toBe(callsAfterFirst)
  })
})
