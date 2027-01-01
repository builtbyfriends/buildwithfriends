import { BwfClient } from "../../packages/client/src/client.ts"
import type { ChaosProxyHandle } from "./proxy.ts"
import type { ChaosActor } from "./stack.ts"
import type { DesktopSessionHandle } from "./tier2.ts"
import type { ChaosFinding, ReplayEvent } from "./types.ts"

export interface BreakerOptions {
  readonly proxy: ChaosProxyHandle
  readonly directGatewayUrl: string
  readonly tenantID: string
  readonly generalChannelID: string
  readonly voiceChannelID: string
  readonly owner: ChaosActor
  readonly bots: ReadonlyArray<ChaosActor>
  readonly outsider?: ChaosActor
  readonly desktopSession?: DesktopSessionHandle
  readonly seed: number
  readonly onFinding: (finding: ChaosFinding) => void
  readonly onEvent: (event: Omit<ReplayEvent, "seq" | "ts">) => void
}

export interface BreakerSummary {
  readonly wsRevocationTested: boolean
  readonly inviteRaceTested: boolean
  readonly deletedMessageRaceTested: boolean
  readonly voiceGhostTested: boolean
  readonly payloadBombTested: boolean
  readonly desktopMaxBombStepMs: number
}

function openWs(baseUrl: string, tenantID: string, token: string): Promise<WebSocket | null> {
  const wsBase = baseUrl.replace(/^http:/u, "ws:").replace(/^https:/u, "wss:")
  const ws = new WebSocket(
    `${wsBase}/t/${encodeURIComponent(tenantID)}/social/ws?auth_token=${encodeURIComponent(token)}`,
  )
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      ws.close()
      resolve(null)
    }, 3_000)
    ws.addEventListener("open", () => {
      clearTimeout(timer)
      resolve(ws)
    })
    ws.addEventListener("error", () => {
      clearTimeout(timer)
      resolve(null)
    })
  })
}

async function fetchMessages(baseUrl: string, tenantID: string, channelID: string, token: string) {
  const res = await fetch(
    `${baseUrl}/t/${encodeURIComponent(tenantID)}/social/messages/${encodeURIComponent(channelID)}?limit=100`,
    { headers: { authorization: `Bearer ${token}` } },
  )
  if (!res.ok) return [] as Array<{ id: string; body: string }>
  const raw = await res.json()
  const arr = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && raw !== null && "messages" in raw
      ? raw.messages
      : []
  return Array.isArray(arr)
    ? arr.filter(
        (m): m is { id: string; body: string } => typeof m === "object" && m !== null && "id" in m && "body" in m,
      )
    : []
}

/**
 * Targeted Adversarial Race & Payload-Bomb Breaker Suite.
 * Actively tries to break stateful security boundaries, concurrency invariants, and native desktop rendering.
 */
export async function runBreakers(options: BreakerOptions): Promise<BreakerSummary> {
  const tid = encodeURIComponent(options.tenantID)
  const prevFaultRate = 0
  options.proxy.setFaultRate(0)

  let wsRevocationTested = false
  let inviteRaceTested = false
  let deletedMessageRaceTested = false
  let voiceGhostTested = false
  let payloadBombTested = false
  let desktopMaxBombStepMs = 0

  // ---------------------------------------------------------------------------
  // Breaker 1: Live WebSocket Revocation After Member Removal / Block
  // ---------------------------------------------------------------------------
  const victimBot = options.bots.at(-1)
  let victimRemoved = false
  if (victimBot && options.bots.length >= 2) {
    wsRevocationTested = true
    const victimWs = await openWs(options.directGatewayUrl, options.tenantID, victimBot.token)
    if (victimWs) {
      // Remove victim from the space while their WS is already open
      const kickRes = await fetch(
        `${options.directGatewayUrl}/api/tenants/${tid}/members/${encodeURIComponent(victimBot.userID)}`,
        {
          method: "DELETE",
          headers: { authorization: `Bearer ${options.owner.token}` },
        },
      )
      victimRemoved = kickRes.ok
      if (!kickRes.ok) {
        options.onFinding({
          id: `ws-revocation-kick-${Date.now()}`,
          tier: 1,
          severity: "high",
          category: "http-5xx",
          message: `DELETE /members failed (${kickRes.status}) while testing live WebSocket revocation`,
          timestampMs: Date.now(),
          seed: options.seed,
          detail: { userID: victimBot.userID, status: kickRes.status },
        })
      }
      await Bun.sleep(150)

      const revokedMarker = `REVOKED_WS_BYPASS_${options.seed}`
      if (kickRes.ok && victimWs.readyState === WebSocket.OPEN) {
        victimWs.send(
          JSON.stringify({
            type: "chat.send",
            channelID: options.generalChannelID,
            body: revokedMarker,
          }),
        )
        await Bun.sleep(250)
        const msgs = await fetchMessages(
          options.directGatewayUrl,
          options.tenantID,
          options.generalChannelID,
          options.owner.token,
        )
        if (msgs.some((m) => m.body.includes(revokedMarker))) {
          options.onFinding({
            id: `ws-revocation-${Date.now()}`,
            tier: 1,
            severity: "critical",
            category: "rbac-breach",
            message: `Removed member (${victimBot.userID}) successfully sent a message over their already-open Social WebSocket after DELETE /members`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { userID: victimBot.userID, marker: revokedMarker },
          })
        }
      }
      if (victimWs.readyState === WebSocket.OPEN) victimWs.close()
    }
    options.onEvent({ tier: 1, actor: "breaker", action: "breaker:ws-revocation" })
  }

  // ---------------------------------------------------------------------------
  // Breaker 2: Single-Use Invite Link Thundering Herd (maxUses: 1)
  // ---------------------------------------------------------------------------
  if (options.outsider && victimBot && victimRemoved) {
    inviteRaceTested = true
    const createRes = await fetch(`${options.directGatewayUrl}/api/tenants/${tid}/invite-links`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.owner.token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ role: "member", maxUses: 1 }),
    })
    if (createRes.ok) {
      const rawLink: unknown = await createRes.json()
      const linkCode =
        typeof rawLink === "object" && rawLink !== null && "code" in rawLink && typeof rawLink.code === "string"
          ? rawLink.code
          : undefined
      if (linkCode) {
        // Race 2 non-members (outsider + just-kicked victimBot) simultaneously against maxUses=1
        const racers = [options.outsider, victimBot]
        const joinResults = await Promise.all(
          racers.map(async (racer) => {
            const res = await fetch(
              `${options.directGatewayUrl}/api/invite-links/${encodeURIComponent(linkCode)}/join`,
              {
                method: "POST",
                headers: { authorization: `Bearer ${racer.token}` },
              },
            )
            const rawBody: unknown = res.ok ? await res.json() : undefined
            const joined =
              typeof rawBody === "object" && rawBody !== null && "joined" in rawBody && rawBody.joined === true
            return { userID: racer.userID, ok: res.ok, status: res.status, joined }
          }),
        )
        const okCount = joinResults.filter((r) => r.ok).length
        const joinedCount = joinResults.filter((r) => r.joined).length
        if (okCount > 1 || joinedCount > 1) {
          options.onFinding({
            id: `invite-race-${Date.now()}`,
            tier: 1,
            severity: "critical",
            category: "race-condition",
            message: `Single-use invite link (maxUses=1) accepted ${okCount} concurrent joins (${joinedCount} new)`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { code: linkCode, okCount, joinedCount, results: joinResults },
          })
        }
      }
    }
    options.onEvent({ tier: 1, actor: "breaker", action: "breaker:invite-max-uses-race" })
  }

  // ---------------------------------------------------------------------------
  // Breaker 3: Deleted-Message Resurrection (chat.delete vs chat.edit/react)
  // ---------------------------------------------------------------------------
  const botA = options.bots[0]
  if (botA) {
    deletedMessageRaceTested = true
    const ws = await openWs(options.directGatewayUrl, options.tenantID, botA.token)
    if (ws) {
      const targetMarker = `DELETE_TARGET_${options.seed}`
      ws.send(JSON.stringify({ type: "chat.send", channelID: options.generalChannelID, body: targetMarker }))
      await Bun.sleep(200)
      const msgs = await fetchMessages(
        options.directGatewayUrl,
        options.tenantID,
        options.generalChannelID,
        options.owner.token,
      )
      const target = msgs.find((m) => m.body === targetMarker)
      if (target) {
        const zombieMarker = `ZOMBIE_EDIT_${options.seed}`
        ws.send(JSON.stringify({ type: "chat.delete", channelID: options.generalChannelID, messageID: target.id }))
        ws.send(
          JSON.stringify({
            type: "chat.edit",
            channelID: options.generalChannelID,
            messageID: target.id,
            body: zombieMarker,
          }),
        )
        ws.send(
          JSON.stringify({
            type: "chat.react",
            channelID: options.generalChannelID,
            messageID: target.id,
            emoji: "💀",
          }),
        )
        await Bun.sleep(250)
        const after = await fetchMessages(
          options.directGatewayUrl,
          options.tenantID,
          options.generalChannelID,
          options.owner.token,
        )
        const resurrected = after.find((m) => m.id === target.id || m.body === zombieMarker)
        if (resurrected) {
          options.onFinding({
            id: `zombie-msg-${Date.now()}`,
            tier: 1,
            severity: "high",
            category: "race-condition",
            message: `Deleted message ${target.id} was still present or edited after chat.delete`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { messageID: target.id, body: resurrected.body.slice(0, 80) },
          })
        }
      }
      ws.close()
    }
    options.onEvent({ tier: 1, actor: "breaker", action: "breaker:deleted-message-race" })
  }

  // ---------------------------------------------------------------------------
  // Breaker 4: Voice Ghost Roster After Abrupt Disconnect Storm
  // ---------------------------------------------------------------------------
  if (options.bots.length >= 2) {
    voiceGhostTested = true
    const observerWs = await openWs(options.directGatewayUrl, options.tenantID, options.owner.token)
    let latestVoiceRosterCount = 0
    if (observerWs) {
      observerWs.addEventListener("message", (event) => {
        const raw = typeof event.data === "string" ? event.data : String(event.data)
        for (const ev of BwfClient.decodeSocialBatch(raw)) {
          if (ev.type === "voice.roster" && ev.channelID === options.voiceChannelID) {
            latestVoiceRosterCount = ev.participants.length
          }
        }
      })

      const voiceBots = options.bots.slice(0, Math.min(4, options.bots.length))
      const sockets = (
        await Promise.all(voiceBots.map((b) => openWs(options.directGatewayUrl, options.tenantID, b.token)))
      ).filter((s): s is WebSocket => s !== null)

      for (const s of sockets) {
        s.send(JSON.stringify({ type: "voice.join", channelID: options.voiceChannelID }))
        s.send(JSON.stringify({ type: "voice.floor.claim", channelID: options.voiceChannelID }))
      }
      await Bun.sleep(200)
      // Abruptly close all voice sockets simultaneously
      for (const s of sockets) s.close(4000, "abrupt-voice-drop")
      await Bun.sleep(450)

      if (latestVoiceRosterCount > 0) {
        options.onFinding({
          id: `voice-ghost-${Date.now()}`,
          tier: 1,
          severity: "high",
          category: "desync",
          message: `Voice roster retained ${latestVoiceRosterCount} ghost participant(s) after all voice sockets closed`,
          timestampMs: Date.now(),
          seed: options.seed,
          detail: { voiceChannelID: options.voiceChannelID, ghostCount: latestVoiceRosterCount },
        })
      }
      observerWs.close()
    }
    options.onEvent({ tier: 1, actor: "breaker", action: "breaker:voice-ghost-roster" })
  }

  // ---------------------------------------------------------------------------
  // Breaker 5: Server + Native Desktop Payload Bombs (100KB string, nested MD, flood)
  // ---------------------------------------------------------------------------
  if (botA) {
    payloadBombTested = true
    const ws = await openWs(options.directGatewayUrl, options.tenantID, botA.token)
    if (ws) {
      const bombs: ReadonlyArray<string> = [
        `BOMB_100KB_${"A".repeat(100_000)}`,
        `${"> ".repeat(120)}deeply nested quote bomb`,
        `| col1 | col2 | col3 |\n| --- | --- | --- |\n${"| x | y | z |\n".repeat(80)}`,
        `ZALGO_RTL_\u202e${"Z\u0300\u0301\u0302\u0303\u0304\u0305\u0306\u0307".repeat(400)}\u202c`,
      ]
      for (const body of bombs) {
        ws.send(JSON.stringify({ type: "chat.send", channelID: options.generalChannelID, body }))
      }
      // Rapid 120-message flood burst
      for (let i = 0; i < 120; i += 1) {
        ws.send(
          JSON.stringify({
            type: "chat.send",
            channelID: options.generalChannelID,
            body: `FLOOD_${options.seed}_${i} ${"🔥".repeat(12)}`,
          }),
        )
      }
      await Bun.sleep(400)
      ws.close()
    }

    // Measure native desktop responsiveness & strict UI audit right after bombs land in #General
    if (options.desktopSession && options.desktopSession.isAlive()) {
      const t0 = performance.now()
      try {
        await options.desktopSession.client.clock(50).catch(() => undefined)
        await options.desktopSession.client.tree()
        const audit = await options.desktopSession.client.audit(true)
        desktopMaxBombStepMs = Math.round(performance.now() - t0)
        if (desktopMaxBombStepMs > 400) {
          options.onFinding({
            id: `bomb-stall-${Date.now()}`,
            tier: 2,
            severity: "high",
            category: "frame-stall",
            message: `Desktop stalled for ${desktopMaxBombStepMs}ms after 100KB/markdown/flood payload bombs`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { desktopMaxBombStepMs },
          })
        }
        for (const f of audit.findings) {
          options.onFinding({
            id: `bomb-audit-${Date.now()}-${f.rule}`,
            tier: 2,
            severity: "high",
            category: "ui-audit",
            message: `[post-bomb] Desktop strict UI audit [${f.rule}]: ${f.detail}`,
            timestampMs: Date.now(),
            seed: options.seed,
            detail: { rule: f.rule, measured: f.measured, limit: f.limit },
          })
        }
      } catch (error) {
        options.onFinding({
          id: `bomb-crash-${Date.now()}`,
          tier: 2,
          severity: "critical",
          category: "client-crash",
          message: `Desktop crashed or froze after payload bombs: ${error instanceof Error ? error.message : String(error)}`,
          timestampMs: Date.now(),
          seed: options.seed,
        })
      }
    }
    options.onEvent({ tier: 1, actor: "breaker", action: "breaker:payload-bombs" })
  }

  options.proxy.setFaultRate(prevFaultRate)

  return {
    wsRevocationTested,
    inviteRaceTested,
    deletedMessageRaceTested,
    voiceGhostTested,
    payloadBombTested,
    desktopMaxBombStepMs,
  }
}
