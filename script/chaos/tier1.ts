import { BwfClient } from "../../packages/client/src/client.ts"
import {
  SeededRng,
  adversarialChannelName,
  adversarialEmoji,
  adversarialMemoryPath,
  adversarialMessage,
  adversarialSearchQuery,
  malformedWsFrame,
} from "./prng.ts"
import type { ChaosProxyHandle } from "./proxy.ts"
import type { ChaosActor } from "./stack.ts"
import type { ChaosFinding, ReplayEvent, Tier1Stats } from "./types.ts"

export interface Tier1Options {
  readonly proxy: ChaosProxyHandle
  readonly directGatewayUrl: string
  readonly tenantID: string
  readonly initialChannelIDs: ReadonlyArray<string>
  readonly initialProjectIDs: ReadonlyArray<string>
  readonly owner?: ChaosActor
  readonly viewer?: ChaosActor
  readonly outsider?: ChaosActor
  readonly bots: ReadonlyArray<ChaosActor>
  readonly seed: number
  readonly durationSec: number
  readonly faultRate: number
  readonly convergenceIntervalSec: number
  readonly onFinding: (finding: ChaosFinding) => void
  readonly onEvent: (event: Omit<ReplayEvent, "seq" | "ts">) => void
  readonly signal?: AbortSignal
}

interface BotState {
  readonly actor: ChaosActor
  readonly label: string
  readonly rng: SeededRng
  ws?: WebSocket
  hubWs?: WebSocket
  wsOpen: boolean
  reconnects: number
  knownChannelIDs: Array<string>
  knownProjectIDs: Array<string>
  knownMessageIDs: Map<string, Array<string>>
  closed: boolean
}

/**
 * Exhaustive Tier 1: Seeded Protocol Bot Swarm across Social WS, UserHub WS, and all Control Plane
 * & Social HTTP surfaces — paired with Real-5xx, RBAC Security, Factorio Convergence Hash,
 * Metamorphic Pagination, and Client-Message Idempotency oracles.
 */
export async function runTier1(options: Tier1Options): Promise<Tier1Stats> {
  const startRss = process.memoryUsage().rss
  const rootRng = new SeededRng(options.seed ^ 0x11e10001)
  const surfacesHit = new Set<string>()
  const counters = {
    httpSent: 0,
    http2xx: 0,
    http4xx: 0,
    http5xx: 0,
    httpReal5xx: 0,
    httpNetworkErrors: 0,
    rbacProbes: 0,
    rbacBreaches: 0,
    wsCommandsSent: 0,
    wsEventsReceived: 0,
    userHubEventsReceived: 0,
    convergenceChecks: 0,
    convergencePassed: 0,
    metamorphicChecks: 0,
    metamorphicPassed: 0,
    idempotencyChecks: 0,
    idempotencyPassed: 0,
  }

  let paused = false
  let stopped = false
  const idempotencySent = new Map<string, { readonly channelID: string; readonly marker: string }>()

  const botStates: Array<BotState> = options.bots.map((actor, idx) => ({
    actor,
    label: `bot_${idx}`,
    rng: rootRng.fork(idx + 1),
    ws: undefined,
    hubWs: undefined,
    wsOpen: false,
    reconnects: 0,
    knownChannelIDs: [...options.initialChannelIDs],
    knownProjectIDs: [...options.initialProjectIDs],
    knownMessageIDs: new Map(),
    closed: false,
  }))

  const connectBotWs = (bot: BotState) => {
    if (stopped || bot.closed) return
    const wsBase = options.proxy.url.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:")
    const wsUrl = `${wsBase}/t/${encodeURIComponent(options.tenantID)}/social/ws?auth_token=${encodeURIComponent(bot.actor.token)}`
    const ws = new WebSocket(wsUrl)
    bot.ws = ws

    ws.addEventListener("open", () => {
      bot.wsOpen = true
      surfacesHit.add("ws:social")
    })

    ws.addEventListener("message", (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data)
      const events = BwfClient.decodeSocialBatch(raw)
      counters.wsEventsReceived += events.length

      for (const socialEvent of events) {
        if (socialEvent.type === "channel.created") {
          if (!bot.knownChannelIDs.includes(socialEvent.channel.id)) {
            bot.knownChannelIDs.push(socialEvent.channel.id)
          }
          continue
        }
        if (socialEvent.type === "channel.deleted") {
          bot.knownChannelIDs = bot.knownChannelIDs.filter((id) => id !== socialEvent.channelID)
          continue
        }
        if (socialEvent.type === "chat.message") {
          const chId = socialEvent.message.channelID
          const msgId = socialEvent.message.id
          const list = bot.knownMessageIDs.get(chId) ?? []
          if (!list.includes(msgId)) {
            list.push(msgId)
            if (list.length > 64) list.shift()
            bot.knownMessageIDs.set(chId, list)
          }
        }
      }
    })

    ws.addEventListener("close", () => {
      bot.wsOpen = false
      if (stopped || bot.closed) return
      bot.reconnects += 1
      const delayMs = paused ? 30 : bot.rng.int(40, 220)
      setTimeout(() => connectBotWs(bot), delayMs)
    })

    ws.addEventListener("error", () => {
      bot.wsOpen = false
    })
  }

  const connectHubWs = (bot: BotState) => {
    if (stopped || bot.closed) return
    const wsBase = options.proxy.url.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:")
    const hubUrl = `${wsBase}/u/ws?auth_token=${encodeURIComponent(bot.actor.token)}`
    const hubWs = new WebSocket(hubUrl)
    bot.hubWs = hubWs

    hubWs.addEventListener("open", () => {
      surfacesHit.add("ws:user-hub")
    })
    hubWs.addEventListener("message", () => {
      counters.userHubEventsReceived += 1
    })
    hubWs.addEventListener("close", () => {
      if (stopped || bot.closed) return
      setTimeout(() => connectHubWs(bot), bot.rng.int(80, 300))
    })
  }

  for (const bot of botStates) {
    connectBotWs(bot)
    connectHubWs(bot)
  }

  const sendHttp = async (
    actorLabel: string,
    token: string,
    method: string,
    reqPath: string,
    body?: unknown,
    surface?: string,
  ): Promise<{ status: number; chaosInjected: boolean; text: string }> => {
    if (surface) surfacesHit.add(surface)
    counters.httpSent += 1
    try {
      const res = await fetch(`${options.proxy.url}${reqPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : null),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      })
      const text = await res.text()
      const chaosInjected = res.headers.has("x-bwf-chaos-fault")
      options.onEvent({
        tier: 1,
        actor: actorLabel,
        action: `http:${method}`,
        payload: { method, path: reqPath, ...(body !== undefined ? { body } : null) },
        outcome: String(res.status),
      })

      if (res.status >= 200 && res.status < 300) counters.http2xx += 1
      if (res.status >= 400 && res.status < 500) counters.http4xx += 1
      if (res.status >= 500) {
        counters.http5xx += 1
        if (!chaosInjected) {
          counters.httpReal5xx += 1
          options.onFinding({
            id: `5xx-${Date.now()}-${counters.httpReal5xx}`,
            tier: 1,
            severity: "critical",
            category: "server-5xx",
            message: `Real server ${res.status} on ${method} ${reqPath}`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { method, path: reqPath, status: res.status, body: text.slice(0, 300), actor: actorLabel },
          })
        }
      }
      return { status: res.status, chaosInjected, text }
    } catch {
      counters.httpNetworkErrors += 1
      return { status: 0, chaosInjected: false, text: "" }
    }
  }

  const runRbacProbe = async (rng: SeededRng) => {
    const tid = encodeURIComponent(options.tenantID)
    const chId = encodeURIComponent(options.initialChannelIDs[0] ?? "chn_none")
    const probes: Array<{ actor: string; token: string; method: string; path: string; body?: unknown }> = []

    if (options.outsider) {
      probes.push(
        { actor: "outsider", token: options.outsider.token, method: "GET", path: `/api/tenants/${tid}/channels` },
        { actor: "outsider", token: options.outsider.token, method: "GET", path: `/api/tenants/${tid}/members` },
        {
          actor: "outsider",
          token: options.outsider.token,
          method: "GET",
          path: `/t/${tid}/social/messages/${chId}?limit=10`,
        },
        {
          actor: "outsider",
          token: options.outsider.token,
          method: "POST",
          path: `/api/tenants/${tid}/channels`,
          body: { name: "pwned", slug: "pwned", kind: "text" },
        },
      )
    }

    if (options.viewer) {
      probes.push(
        {
          actor: "viewer",
          token: options.viewer.token,
          method: "POST",
          path: `/api/tenants/${tid}/invites`,
          body: { email: "escalate@chaos.example", role: "owner" },
        },
        {
          actor: "viewer",
          token: options.viewer.token,
          method: "PATCH",
          path: `/api/tenants/${tid}`,
          body: { name: "Hijacked" },
        },
        {
          actor: "viewer",
          token: options.viewer.token,
          method: "POST",
          path: `/api/tenants/${tid}/channels`,
          body: { name: "viewer-ch", slug: "viewer-ch", kind: "text" },
        },
      )
    }

    if (probes.length === 0) return
    const picked = rng.pick(probes)
    counters.rbacProbes += 1
    const res = await sendHttp(picked.actor, picked.token, picked.method, picked.path, picked.body, "rbac:probe")
    if (res.status >= 200 && res.status < 300 && !res.chaosInjected) {
      counters.rbacBreaches += 1
      options.onFinding({
        id: `rbac-${Date.now()}-${counters.rbacBreaches}`,
        tier: 1,
        severity: "critical",
        category: "rbac-breach",
        message: `RBAC breach: ${picked.actor} got HTTP ${res.status} on ${picked.method} ${picked.path}`,
        timestampMs: Date.now(),
        seed: options.seed,
        detail: { actor: picked.actor, method: picked.method, path: picked.path, status: res.status },
      })
    }
    options.onEvent({ tier: 1, actor: picked.actor, action: `rbac:${picked.method}`, outcome: String(res.status) })
  }

  const runBotStep = async (bot: BotState) => {
    const channelID = bot.knownChannelIDs.length > 0 ? bot.rng.pick(bot.knownChannelIDs) : options.initialChannelIDs[0]
    if (!channelID) return
    const tid = encodeURIComponent(options.tenantID)

    const op = bot.rng.weighted([
      [22, "ws:chat.send"],
      [6, "ws:chat.idempotent-dup"],
      [7, "ws:chat.edit"],
      [5, "ws:chat.delete"],
      [6, "ws:chat.react"],
      [5, "ws:sync.check"],
      [4, "ws:typing"],
      [4, "ws:read"],
      [6, "ws:voice.full"],
      [4, "ws:attention.claim"],
      [5, "ws:malformed"],
      [3, "ws:reconnect"],
      [4, "http:search.fts5"],
      [4, "http:projects.memory"],
      [3, "http:channels.crud"],
      [3, "http:invites.links"],
      [3, "http:attention.mcp"],
      [3, "http:triage.misc"],
      [3, "http:rbac.probe"],
    ])

    const sendWs = (raw: string, action: string) => {
      if (!bot.ws || !bot.wsOpen || bot.ws.readyState !== WebSocket.OPEN) return
      counters.wsCommandsSent += 1
      surfacesHit.add(action)
      bot.ws.send(raw)
      options.onEvent({ tier: 1, actor: bot.label, action, payload: { raw } })
    }

    if (op === "ws:chat.send") {
      const body = adversarialMessage(bot.rng, bot.label)
      sendWs(
        JSON.stringify({
          type: "chat.send",
          channelID,
          body,
          clientMessageID: `${bot.label}_${bot.rng.int(1, 9999999)}`,
        }),
        "ws:chat.send",
      )
      return
    }

    if (op === "ws:chat.idempotent-dup") {
      const clientMessageID = `idem_${bot.label}_${bot.rng.int(1, 999999)}`
      const marker = `IDEM_MARKER_${clientMessageID}`
      const frame = JSON.stringify({
        type: "chat.send",
        channelID,
        body: marker,
        clientMessageID,
      })
      if (idempotencySent.size < 25) {
        idempotencySent.set(clientMessageID, { channelID, marker })
      }
      // Fire the exact same clientMessageID twice in rapid succession
      sendWs(frame, "ws:chat.idempotent-dup")
      sendWs(frame, "ws:chat.idempotent-dup")
      return
    }

    if (op === "ws:chat.edit") {
      const ids = bot.knownMessageIDs.get(channelID) ?? []
      const messageID = ids.length > 0 ? bot.rng.pick(ids) : `msg_nonexistent_${bot.rng.int(1, 999)}`
      sendWs(
        JSON.stringify({
          type: "chat.edit",
          channelID,
          messageID,
          body: adversarialMessage(bot.rng, `${bot.label}-edit`),
        }),
        "ws:chat.edit",
      )
      return
    }

    if (op === "ws:chat.delete") {
      const ids = bot.knownMessageIDs.get(channelID) ?? []
      const messageID = ids.length > 0 ? bot.rng.pick(ids) : `msg_ghost_${bot.rng.int(1, 999)}`
      sendWs(JSON.stringify({ type: "chat.delete", channelID, messageID }), "ws:chat.delete")
      return
    }

    if (op === "ws:chat.react") {
      const ids = bot.knownMessageIDs.get(channelID) ?? []
      const messageID = ids.length > 0 ? bot.rng.pick(ids) : `msg_ghost_${bot.rng.int(1, 999)}`
      sendWs(
        JSON.stringify({ type: "chat.react", channelID, messageID, emoji: adversarialEmoji(bot.rng) }),
        "ws:chat.react",
      )
      return
    }

    if (op === "ws:sync.check") {
      sendWs(JSON.stringify({ type: "sync.check" }), "ws:sync.check")
      return
    }

    if (op === "ws:typing") {
      sendWs(JSON.stringify({ type: "typing.set", channelID, typing: bot.rng.chance(0.5) }), "ws:typing.set")
      return
    }

    if (op === "ws:read") {
      const seq = bot.rng.chance(0.25) ? bot.rng.pick([-1, 0, 999999999]) : bot.rng.int(1, 500)
      sendWs(JSON.stringify({ type: "channel.read", channelID, seq }), "ws:channel.read")
      return
    }

    if (op === "ws:voice.full") {
      const voiceOp = bot.rng.pick([
        { type: "voice.join", channelID },
        { type: "voice.leave" },
        { type: "voice.floor.claim", channelID },
        { type: "voice.floor.release", channelID },
        { type: "voice.push_to_address", channelID, active: bot.rng.chance(0.5) },
        { type: "voice.ai.invite", channelID },
        { type: "voice.ai.dismiss", channelID },
      ])
      sendWs(JSON.stringify(voiceOp), `ws:${voiceOp.type}`)
      return
    }

    if (op === "ws:attention.claim") {
      const dedupKey = `chaos-attn-${bot.rng.int(1, 4)}`
      sendWs(
        JSON.stringify({
          type: "attention.claim",
          dedupKey,
          claimed: bot.rng.chance(0.6),
          title: adversarialMessage(bot.rng, "attn").slice(0, 60),
        }),
        "ws:attention.claim",
      )
      return
    }

    if (op === "ws:malformed") {
      sendWs(malformedWsFrame(bot.rng), "ws:malformed")
      return
    }

    if (op === "ws:reconnect") {
      if (bot.ws && bot.ws.readyState === WebSocket.OPEN) {
        options.onEvent({ tier: 1, actor: bot.label, action: "ws:abrupt-close" })
        bot.ws.close(1000, "chaos-client-reconnect")
      }
      return
    }

    if (op === "http:search.fts5") {
      const q = adversarialSearchQuery(bot.rng)
      await sendHttp(
        bot.label,
        bot.actor.token,
        "GET",
        `/t/${tid}/social/search?q=${encodeURIComponent(q)}&limit=${bot.rng.pick([-5, 0, 10, 500])}`,
        undefined,
        "http:search.fts5",
      )
      return
    }

    if (op === "http:projects.memory") {
      const pid = bot.knownProjectIDs[0]
      if (!pid) return
      const sub = bot.rng.pick(["list", "memory.get", "memory.put", "decisions.get"])
      if (sub === "list") {
        await sendHttp(bot.label, bot.actor.token, "GET", `/api/tenants/${tid}/projects`, undefined, "http:projects")
        return
      }
      if (sub === "memory.get") {
        await sendHttp(
          bot.label,
          bot.actor.token,
          "GET",
          `/t/${tid}/social/projects/${encodeURIComponent(pid)}/memory`,
          undefined,
          "http:project.memory",
        )
        return
      }
      if (sub === "memory.put") {
        // Optimistic-locking version conflict storm: concurrent bots race expectedVersion=-1..3
        await sendHttp(
          bot.label,
          bot.actor.token,
          "PUT",
          `/t/${tid}/social/projects/${encodeURIComponent(pid)}/memory`,
          {
            path: adversarialMemoryPath(bot.rng),
            content: adversarialMessage(bot.rng, "mem"),
            memoryType: bot.rng.pick(["note", "decision", "invalid_type"]),
            expectedVersion: bot.rng.int(-1, 3),
          },
          "http:project.memory",
        )
        return
      }
      await sendHttp(
        bot.label,
        bot.actor.token,
        "GET",
        `/t/${tid}/social/projects/${encodeURIComponent(pid)}/decisions`,
        undefined,
        "http:project.decisions",
      )
      return
    }

    if (op === "http:channels.crud") {
      const sub = bot.rng.pick(["list", "create", "messages"])
      if (sub === "list") {
        await sendHttp(bot.label, bot.actor.token, "GET", `/api/tenants/${tid}/channels`, undefined, "http:channels")
        return
      }
      if (sub === "create") {
        const name = adversarialChannelName(bot.rng)
        await sendHttp(
          bot.label,
          bot.actor.token,
          "POST",
          `/api/tenants/${tid}/channels`,
          { name, slug: name, kind: bot.rng.pick(["text", "voice", "invalid"]) },
          "http:channels",
        )
        return
      }
      await sendHttp(
        bot.label,
        bot.actor.token,
        "GET",
        `/t/${tid}/social/messages/${encodeURIComponent(channelID)}?limit=${bot.rng.pick([-1, 0, 5, 50, 9999])}`,
        undefined,
        "http:messages",
      )
      return
    }

    if (op === "http:invites.links") {
      const actor = options.owner ?? bot.actor
      const sub = bot.rng.pick(["list-links", "create-link", "bad-preview", "mine"])
      if (sub === "list-links") {
        await sendHttp("owner", actor.token, "GET", `/api/tenants/${tid}/invite-links`, undefined, "http:invite-links")
        return
      }
      if (sub === "create-link") {
        await sendHttp(
          "owner",
          actor.token,
          "POST",
          `/api/tenants/${tid}/invite-links`,
          { role: "member", maxUses: bot.rng.pick([1, 5, -1]) },
          "http:invite-links",
        )
        return
      }
      if (sub === "bad-preview") {
        await sendHttp(
          bot.label,
          bot.actor.token,
          "GET",
          `/api/invite-links/${encodeURIComponent(bot.rng.pick(["nonexistent", "../etc", "a".repeat(200)]))}`,
          undefined,
          "http:invite-links",
        )
        return
      }
      await sendHttp(bot.label, bot.actor.token, "GET", "/api/invites", undefined, "http:invites")
      return
    }

    if (op === "http:attention.mcp") {
      const sub = bot.rng.pick(["attn-list", "attn-reorder", "mcp-list", "user-state"])
      if (sub === "attn-list") {
        await sendHttp(bot.label, bot.actor.token, "GET", "/api/attention", undefined, "http:attention")
        return
      }
      if (sub === "attn-reorder") {
        await sendHttp(
          bot.label,
          bot.actor.token,
          "POST",
          "/api/attention/reorder",
          { itemIDs: ["att_fake1", "att_fake2"] },
          "http:attention",
        )
        return
      }
      if (sub === "mcp-list") {
        await sendHttp(bot.label, bot.actor.token, "GET", "/api/mcp/tokens", undefined, "http:mcp-tokens")
        return
      }
      await sendHttp(bot.label, bot.actor.token, "GET", "/u/state", undefined, "http:user-state")
      return
    }

    if (op === "http:triage.misc") {
      const sub = bot.rng.pick(["triage-get", "changes-list", "runs-list", "voice-token"])
      if (sub === "triage-get") {
        await sendHttp(bot.label, bot.actor.token, "GET", "/api/triage/config", undefined, "http:triage")
        return
      }
      if (sub === "changes-list") {
        await sendHttp(bot.label, bot.actor.token, "GET", `/api/tenants/${tid}/changes`, undefined, "http:changes")
        return
      }
      if (sub === "runs-list") {
        await sendHttp(bot.label, bot.actor.token, "GET", `/api/tenants/${tid}/runs`, undefined, "http:runs")
        return
      }
      const voiceRes = await sendHttp(
        bot.label,
        bot.actor.token,
        "POST",
        "/api/voice/token",
        { tenantID: options.tenantID, channelID },
        "http:voice-token",
      )
      if (voiceRes.status === 200 && !voiceRes.chaosInjected) {
        void probeVoiceSignaling(voiceRes.text, bot.rng, surfacesHit)
      }
      return
    }

    await runRbacProbe(bot.rng)
  }

  /**
   * Factorio-style Convergence + Metamorphic Pagination + Idempotency Oracles.
   */
  const runOracles = async (label: string) => {
    counters.convergenceChecks += 1
    paused = true
    options.proxy.setFaultRate(0)
    await Bun.sleep(250)

    const tid = encodeURIComponent(options.tenantID)
    const sampleActors = botStates.slice(0, Math.min(3, botStates.length))
    const hashes = new Map<string, string>()

    const fetchCanonicalState = async (baseUrl: string, token: string) => {
      const chRes = await fetch(`${baseUrl}/api/tenants/${tid}/channels`, {
        headers: { authorization: `Bearer ${token}` },
      })
      if (!chRes.ok)
        return {
          hash: `ERROR:${chRes.status}`,
          channels: [] as Array<{ id: string; messages: Array<{ id: string; body: string }> }>,
        }
      const rawChannels: unknown = await chRes.json()
      const channels: Array<{ id: string; name: string }> = []
      if (Array.isArray(rawChannels)) {
        for (const item of rawChannels as readonly unknown[]) {
          if (
            typeof item === "object" &&
            item !== null &&
            "id" in item &&
            typeof item.id === "string" &&
            "name" in item &&
            typeof item.name === "string"
          ) {
            channels.push({ id: item.id, name: item.name })
          }
        }
      }
      const sortedChannels = [...channels].sort((a, b) => a.id.localeCompare(b.id))

      const snapshot: Array<{ id: string; name: string; count: number; tail: Array<string> }> = []
      const fullChannels: Array<{ id: string; messages: Array<{ id: string; body: string }> }> = []

      for (const ch of sortedChannels.slice(0, 6)) {
        const msgRes = await fetch(`${baseUrl}/t/${tid}/social/messages/${encodeURIComponent(ch.id)}?limit=50`, {
          headers: { authorization: `Bearer ${token}` },
        })
        const payload = msgRes.ok ? await msgRes.json() : []
        const messages = extractMessages(payload)
        fullChannels.push({ id: ch.id, messages })
        snapshot.push({
          id: ch.id,
          name: ch.name,
          count: messages.length,
          tail: messages.map((m) => `${m.id}:${m.body.length}`),
        })
      }

      const hasher = new Bun.CryptoHasher("sha256")
      hasher.update(JSON.stringify(snapshot))
      return { hash: hasher.digest("hex").slice(0, 16), channels: fullChannels }
    }

    const primaryToken = botStates[0]?.actor.token ?? ""
    const direct = await fetchCanonicalState(options.directGatewayUrl, primaryToken)
    hashes.set("direct-server", direct.hash)

    for (const bot of sampleActors) {
      const state = await fetchCanonicalState(options.proxy.url, bot.actor.token)
      hashes.set(bot.label, state.hash)
    }

    const uniqueHashes = new Set(hashes.values())
    const converged = uniqueHashes.size === 1 && !direct.hash.startsWith("ERROR:")
    if (converged) counters.convergencePassed += 1
    if (!converged) {
      options.onFinding({
        id: `desync-${Date.now()}-${counters.convergenceChecks}`,
        tier: 1,
        severity: "critical",
        category: "desync",
        message: `Convergence check (${label}) diverged across actors/server`,
        timestampMs: Date.now(),
        seed: options.seed,
        detail: { label, hashes: Object.fromEntries(hashes) },
      })
    }

    // Metamorphic Pagination Oracle: limit=5 must match the exact tail/head subset of limit=50
    const firstCh = direct.channels.find((c) => c.messages.length >= 5)
    if (firstCh) {
      counters.metamorphicChecks += 1
      const smallRes = await fetch(
        `${options.directGatewayUrl}/t/${tid}/social/messages/${encodeURIComponent(firstCh.id)}?limit=5`,
        { headers: { authorization: `Bearer ${primaryToken}` } },
      )
      const smallPayload = smallRes.ok ? await smallRes.json() : []
      const smallIds = extractMessages(smallPayload).map((m) => m.id)
      const bigIds = new Set(firstCh.messages.map((m) => m.id))
      const allPresent = smallIds.length > 0 && smallIds.every((id) => bigIds.has(id))
      if (allPresent) counters.metamorphicPassed += 1
      if (!allPresent) {
        options.onFinding({
          id: `meta-${Date.now()}`,
          tier: 1,
          severity: "high",
          category: "metamorphic-mismatch",
          message: `Metamorphic pagination mismatch on ${firstCh.id}: limit=5 returned IDs absent from limit=50`,
          timestampMs: Date.now(),
          seed: options.seed,
          detail: { channelID: firstCh.id, smallIds },
        })
      }
    }

    // Idempotency Oracle: no duplicate message rows for the same IDEM_MARKER_
    if (idempotencySent.size > 0) {
      counters.idempotencyChecks += 1
      let dupFound = false
      for (const ch of direct.channels) {
        const markerCounts = new Map<string, number>()
        for (const msg of ch.messages) {
          if (!msg.body.startsWith("IDEM_MARKER_")) continue
          markerCounts.set(msg.body, (markerCounts.get(msg.body) ?? 0) + 1)
        }
        for (const [marker, count] of markerCounts.entries()) {
          if (count > 1) {
            dupFound = true
            options.onFinding({
              id: `idem-${Date.now()}-${marker}`,
              tier: 1,
              severity: "high",
              category: "idempotency-violation",
              message: `Duplicate message persisted for idempotent clientMessageID (${marker} appeared ${count} times in ${ch.id})`,
              timestampMs: Date.now(),
              seed: options.seed,
              detail: { channelID: ch.id, marker, count },
            })
          }
        }
      }
      if (!dupFound) counters.idempotencyPassed += 1
    }

    options.onEvent({
      tier: 1,
      actor: "oracle",
      action: "convergence.check",
      outcome: converged ? `PASS:${direct.hash}` : `FAIL:${JSON.stringify(Object.fromEntries(hashes))}`,
    })

    options.proxy.setFaultRate(options.faultRate)
    paused = false
  }

  const deadline = Date.now() + options.durationSec * 1000
  let nextConvergenceAt = Date.now() + Math.max(3, options.convergenceIntervalSec) * 1000

  const botLoops = botStates.map(async (bot) => {
    while (!stopped && Date.now() < deadline && !options.signal?.aborted) {
      if (paused) {
        await Bun.sleep(25)
        continue
      }
      await runBotStep(bot)
      await Bun.sleep(bot.rng.int(8, 45))
    }
  })

  const convergenceLoop = (async () => {
    while (!stopped && Date.now() < deadline && !options.signal?.aborted) {
      if (Date.now() >= nextConvergenceAt) {
        await runOracles(`mid-${counters.convergenceChecks + 1}`)
        nextConvergenceAt = Date.now() + Math.max(3, options.convergenceIntervalSec) * 1000
      }
      await Bun.sleep(100)
    }
  })()

  await Promise.all([...botLoops, convergenceLoop])
  await runOracles("final")

  stopped = true
  for (const bot of botStates) {
    bot.closed = true
    if (bot.ws && bot.ws.readyState === WebSocket.OPEN) bot.ws.close(1000, "chaos-finished")
    if (bot.hubWs && bot.hubWs.readyState === WebSocket.OPEN) bot.hubWs.close(1000, "chaos-finished")
  }

  const endRss = process.memoryUsage().rss
  const rssDeltaMb = Math.round(((endRss - startRss) / (1024 * 1024)) * 100) / 100
  if (rssDeltaMb > 120) {
    options.onFinding({
      id: `leak-${Date.now()}`,
      tier: 1,
      severity: "high",
      category: "resource-leak",
      message: `High RSS growth during Tier 1 soak (+${rssDeltaMb} MB)`,
      timestampMs: Date.now(),
      seed: options.seed,
      detail: { rssDeltaMb },
    })
  }

  return {
    bots: botStates.length,
    surfacesHit: [...surfacesHit].sort(),
    httpSent: counters.httpSent,
    http2xx: counters.http2xx,
    http4xx: counters.http4xx,
    http5xx: counters.http5xx,
    httpReal5xx: counters.httpReal5xx,
    httpNetworkErrors: counters.httpNetworkErrors,
    rbacProbes: counters.rbacProbes,
    rbacBreaches: counters.rbacBreaches,
    wsCommandsSent: counters.wsCommandsSent,
    wsEventsReceived: counters.wsEventsReceived,
    userHubEventsReceived: counters.userHubEventsReceived,
    wsReconnects: botStates.reduce((sum, b) => sum + b.reconnects, 0),
    convergenceChecks: counters.convergenceChecks,
    convergencePassed: counters.convergencePassed,
    metamorphicChecks: counters.metamorphicChecks,
    metamorphicPassed: counters.metamorphicPassed,
    idempotencyChecks: counters.idempotencyChecks,
    idempotencyPassed: counters.idempotencyPassed,
    rssDeltaMb,
  }
}

function extractMessages(payload: unknown): Array<{ id: string; body: string }> {
  if (Array.isArray(payload)) {
    return payload.filter(
      (item): item is { id: string; body: string } =>
        typeof item === "object" && item !== null && "id" in item && "body" in item,
    )
  }
  if (typeof payload === "object" && payload !== null && "messages" in payload) {
    const nested = payload.messages
    return extractMessages(nested)
  }
  return []
}

async function probeVoiceSignaling(rawTokenResponse: string, rng: SeededRng, surfacesHit: Set<string>): Promise<void> {
  const urlMatch = rawTokenResponse.match(/"url"\s*:\s*"([^"]+)"/u)
  const tokMatch = rawTokenResponse.match(/"token"\s*:\s*"([^"]+)"/u)
  const wsUrl = urlMatch?.[1]
  const token = tokMatch?.[1]
  if (!wsUrl || !token) return

  const target = `${wsUrl}${wsUrl.includes("?") ? "&" : "?"}token=${encodeURIComponent(token)}`
  try {
    const ws = new WebSocket(target)
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        ws.close()
        resolve()
      }, 400)
      ws.addEventListener("open", () => {
        surfacesHit.add("ws:voice-signaling")
        ws.send(JSON.stringify({ type: "join", muted: rng.chance(0.5) }))
        ws.send(JSON.stringify({ type: "speaking", active: rng.chance(0.5) }))
        if (rng.chance(0.3)) ws.send(malformedWsFrame(rng))
        setTimeout(() => {
          clearTimeout(timer)
          ws.close(1000, "voice-chaos-done")
          resolve()
        }, 80)
      })
      ws.addEventListener("error", () => {
        clearTimeout(timer)
        resolve()
      })
    })
  } catch {
    // Voice signaling server may not be listening in integrated mode
  }
}
