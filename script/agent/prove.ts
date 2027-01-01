import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import path from "node:path"
import { writeCaptionPng } from "./caption.ts"
import { apiCall, getActor, loadCast, signInViaEmailCode } from "./cast.ts"
import {
  AgentError,
  assertToolAllowed,
  emitOutput,
  ensureDir,
  getCopyContext,
  RECORDINGS_DIR,
  REPO_ROOT,
} from "./config.ts"
import type { CopyContext } from "./config.ts"
import { appendTraceEvent, inspectRpc, openDesktopForActor } from "./drive.ts"
import {
  asBoolean,
  asNumber,
  asOptionalString,
  asString,
  asStringArray,
  isJsonArray,
  isJsonObject,
  parseJsonObject,
} from "./json.ts"
import { scrubPii } from "./log.ts"
import { ensureUploadShelf } from "./mock.ts"
import { startCopy, statusCopy, stopCopy } from "./run.ts"

const PKG_VERSION = asString(
  parseJsonObject(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8")).version,
  "0.0.0",
)

export interface ScenarioCheck {
  readonly name: string
  readonly pass: boolean
  readonly detail: string
}

export interface ScenarioMeta {
  readonly scenario: string
  readonly area: string
  readonly actors: ReadonlyArray<string>
  readonly situation: string
  readonly version: string
  readonly recordedAt: string
  readonly servicesReal: ReadonlyArray<string>
  readonly servicesFake: ReadonlyArray<string>
  readonly outboundMessages: number
  readonly expectedErrors: ReadonlyArray<string>
  readonly unexpectedErrors: ReadonlyArray<string>
  readonly pass: boolean
  readonly durationMs: number
  readonly recording?: string
  readonly sideBySide?: string
  readonly sideBySideVideo?: string
  readonly checks: ReadonlyArray<ScenarioCheck>
}

type ScenarioFn = (ctx: CopyContext, opts: { situation: string }) => Promise<ScenarioMeta>

function check(name: string, pass: boolean, detail: string): ScenarioCheck {
  return { name, pass, detail: scrubPii(detail) }
}

function snapshotServiceLogs(ctx: CopyContext): Map<string, number> {
  const offsets = new Map<string, number>()
  for (const name of ["api.log", "chat.log", "auth.log", "users.log"]) {
    const full = path.join(ctx.stateDir, name)
    if (existsSync(full)) offsets.set(name, statSync(full).size)
  }
  return offsets
}

function scanServiceLogErrors(ctx: CopyContext, offsets: Map<string, number>): string[] {
  const hits: string[] = []
  const re = /(blood trap:|UnhandledPromiseRejection|Uncaught\s+\w*Error|panic:|FATAL:|"status":5\d\d)/i
  for (const [name, off] of offsets.entries()) {
    const full = path.join(ctx.stateDir, name)
    if (!existsSync(full)) continue
    const fresh = readFileSync(full, "utf8").slice(off)
    for (const line of fresh.split("\n")) {
      if (re.test(line)) hits.push(`${name}: ${scrubPii(line.trim()).slice(0, 140)}`)
    }
  }
  return hits
}

async function runDesktopFilm(
  socket: string,
  outMp4: string,
  stepsText: string,
  caption: string,
): Promise<{ ok: boolean; path: string; error?: string }> {
  const rawMp4 = outMp4.replace(/\.mp4$/, ".raw.mp4")
  const proc = Bun.spawn(["bun", path.join(REPO_ROOT, "script/film.ts"), "--socket", socket, "--out", rawMp4], {
    cwd: REPO_ROOT,
    stdin: new Blob([stepsText]),
    stdout: "pipe",
    stderr: "pipe",
  })
  const exitCode = await proc.exited
  const stderr = await new Response(proc.stderr).text()
  if (exitCode !== 0 || !existsSync(rawMp4) || statSync(rawMp4).size === 0) {
    return { ok: false, path: rawMp4.replace(/\.mp4$/, ".failed.mp4"), error: stderr.trim() || "empty film" }
  }

  // Burn crisp PNG caption bar at bottom via ffmpeg overlay (works without drawtext)
  const capPng = outMp4.replace(/\.mp4$/, ".caption.png")
  writeCaptionPng(capPng, caption)
  const capProc = Bun.spawnSync(
    [
      "ffmpeg",
      "-loglevel",
      "error",
      "-y",
      "-i",
      rawMp4,
      "-i",
      capPng,
      "-filter_complex",
      "[1:v][0:v]scale2ref=w=iw:h=34[cap][vid];[vid][cap]overlay=0:H-h",
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "18",
      "-movflags",
      "+faststart",
      outMp4,
    ],
    { stdout: "pipe", stderr: "pipe" },
  )
  rmSync(capPng, { force: true })
  if (capProc.exitCode !== 0 || !existsSync(outMp4) || statSync(outMp4).size === 0) {
    return { ok: false, path: rawMp4, error: `caption overlay failed: ${capProc.stderr.toString().slice(0, 160)}` }
  }
  rmSync(rawMp4, { force: true })
  return { ok: true, path: outMp4 }
}

async function uploadMediaFile(
  ctx: CopyContext,
  tenantId: string,
  token: string,
  filePath: string,
  fileName: string,
  mime: string,
): Promise<{ status: number; ok: boolean; mediaId: string }> {
  process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
  const form = new FormData()
  form.append("file", new File([readFileSync(filePath)], fileName, { type: mime }))
  const res = await fetch(`${ctx.gatewayUrl}/t/${tenantId}/social/media`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
    body: form,
  })
  const text = await res.text()
  const parsed = text ? parseJsonObject(text) : {}
  const mediaObj = isJsonObject(parsed.media) ? parsed.media : parsed
  return { status: res.status, ok: res.ok, mediaId: asString(mediaObj.id) }
}

const SCENARIOS: Record<string, { area: string; fn: ScenarioFn }> = {
  "j1-auth-isolation": {
    area: "auth",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      const checks: ScenarioCheck[] = []
      const expectedErrors = ["wrong 6-digit code rejected", "outsider denied", "removed denied", "signed_out 401"]
      const unexpectedErrors: string[] = []

      const freshEmail = `j1-${Date.now().toString(36)}@bwf.example`
      let wrongRejected = false
      try {
        await signInViaEmailCode(ctx, freshEmail, "J1 User", "000000")
      } catch {
        wrongRejected = true
      }
      checks.push(check("wrong_code_rejected", wrongRejected, "expected reject"))
      const okAuth = await signInViaEmailCode(ctx, freshEmail, "J1 User")
      checks.push(check("valid_code_recovers", Boolean(okAuth.token), `user=${okAuth.userId}`))

      const outRes = await apiCall(
        ctx,
        getActor(world, "outsider").token,
        "GET",
        `/api/tenants/${world.acmeTenantId}/channels`,
      )
      checks.push(
        check(
          "outsider_blocked",
          !outRes.ok && (outRes.status === 403 || outRes.status === 404),
          `status=${outRes.status}`,
        ),
      )

      const remRes = await apiCall(
        ctx,
        getActor(world, "removed").token,
        "GET",
        `/api/tenants/${world.acmeTenantId}/channels`,
      )
      checks.push(
        check(
          "removed_blocked",
          !remRes.ok && (remRes.status === 403 || remRes.status === 404),
          `status=${remRes.status}`,
        ),
      )

      const unauth = await apiCall(ctx, "", "GET", "/api/tenants")
      checks.push(check("signed_out_401", unauth.status === 401, `status=${unauth.status}`))

      const inboxObj = parseJsonObject(
        await (await fetch(`${ctx.mockUrl}/_mock/inbox?to=${encodeURIComponent(freshEmail)}`)).text(),
      )
      const inboxCount = asNumber(inboxObj.count)
      checks.push(check("inbox_received_code", inboxCount >= 1, `messages=${inboxCount}`))

      return {
        scenario: "j1-auth-isolation",
        area: "auth",
        actors: ["owner", "outsider", "removed", "signed_out"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "auth", "api", "chat", "users"],
        servicesFake: ["email-inbox"],
        outboundMessages: inboxCount,
        expectedErrors,
        unexpectedErrors,
        pass: checks.every((c) => c.pass) && unexpectedErrors.length === 0,
        durationMs: Math.round(performance.now() - t0),
        checks,
      }
    },
  },

  "j2-space-collab": {
    area: "collab",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      ensureDir(RECORDINGS_DIR)
      const checks: ScenarioCheck[] = []
      const expectedErrors = ["viewer write denied (403)"]
      const unexpectedErrors: string[] = []
      const tag = Date.now().toString(36)

      const owner = getActor(world, "owner")
      const member = getActor(world, "member")
      const viewer = getActor(world, "viewer")

      const traceId = `tr_j2_${tag}`
      const createIssue = await apiCall(
        ctx,
        owner.token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues`,
        { title: `Ship proof ${tag}`, projectID: world.projectId, priority: 2 },
        traceId,
      )
      const issueId = isJsonObject(createIssue.json) ? asString(createIssue.json.id) : ""
      checks.push(check("owner_creates_issue", createIssue.ok && Boolean(issueId), `status=${createIssue.status}`))
      appendTraceEvent(ctx, {
        traceId,
        kind: "scenario.j2",
        actor: "owner",
        status: createIssue.status,
        ok: createIssue.ok,
      })

      const postComment = await apiCall(
        ctx,
        owner.token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${issueId}/comments`,
        { body: `Owner note ${tag}` },
        traceId,
      )
      checks.push(check("owner_comments_issue", postComment.ok, `status=${postComment.status}`))

      const memberRead = await apiCall(ctx, member.token, "GET", `/t/${world.acmeTenantId}/social/issues/${issueId}`)
      checks.push(check("member_sees_issue", memberRead.ok, `status=${memberRead.status}`))
      const memberComment = await apiCall(
        ctx,
        member.token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${issueId}/comments`,
        { body: `Verified by member ${tag}` },
      )
      checks.push(check("member_comments", memberComment.ok, `status=${memberComment.status}`))

      const viewerWrite = await apiCall(ctx, viewer.token, "POST", `/t/${world.acmeTenantId}/social/issues`, {
        title: `Viewer blocked ${tag}`,
      })
      checks.push(check("viewer_write_denied", viewerWrite.status === 403, `status=${viewerWrite.status}`))
      const viewerRead = await apiCall(ctx, viewer.token, "GET", `/t/${world.acmeTenantId}/social/issues/${issueId}`)
      checks.push(check("viewer_reads_after_denial", viewerRead.ok, `status=${viewerRead.status}`))

      // Desktop recording: open BOTH owner and viewer until Live, film both, composite side-by-side MP4 + PNG
      const slug = situation.replace(/[^a-z0-9_-]/gi, "_")
      const ownerMp4 = path.join(RECORDINGS_DIR, `j2-space-collab-${slug}.mp4`)
      const viewerMp4 = path.join(ctx.stateDir, `j2-viewer-${slug}.mp4`)
      const sideBySideMp4 = path.join(RECORDINGS_DIR, `j2-space-collab-side-by-side.mp4`)
      const sideBySidePng = path.join(RECORDINGS_DIR, `j2-space-collab-side-by-side.png`)

      const ownerApp = await openDesktopForActor(ctx, "owner", situation)
      const viewerApp = await openDesktopForActor(ctx, "viewer", situation)

      const steps = ["# j2 desktop walkthrough", "click Issues", `see Ship proof ${tag}`, "wait 0.5"].join("\n")
      const [ownerFilm, viewerFilm] = await Promise.all([
        runDesktopFilm(ownerApp.socket, ownerMp4, steps, `owner | j2-space-collab | ${situation}`),
        runDesktopFilm(viewerApp.socket, viewerMp4, steps, `viewer (read-only) | j2-space-collab | ${situation}`),
      ])

      const ownerSnap = path.join(ctx.stateDir, "j2-owner.png")
      const viewerSnap = path.join(ctx.stateDir, "j2-viewer.png")
      await inspectRpc(ownerApp.socket, "snap", { path: ownerSnap })
      await inspectRpc(viewerApp.socket, "snap", { path: viewerSnap })

      Bun.spawnSync(
        [
          "ffmpeg",
          "-loglevel",
          "error",
          "-y",
          "-i",
          ownerSnap,
          "-i",
          viewerSnap,
          "-filter_complex",
          "hstack=inputs=2",
          sideBySidePng,
        ],
        { stdout: "pipe", stderr: "pipe" },
      )
      checks.push(
        check("side_by_side_png", existsSync(sideBySidePng) && statSync(sideBySidePng).size > 0, sideBySidePng),
      )

      if (ownerFilm.ok && viewerFilm.ok) {
        Bun.spawnSync(
          [
            "ffmpeg",
            "-loglevel",
            "error",
            "-y",
            "-i",
            ownerFilm.path,
            "-i",
            viewerFilm.path,
            "-filter_complex",
            "hstack=inputs=2:shortest=1",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-crf",
            "18",
            "-movflags",
            "+faststart",
            sideBySideMp4,
          ],
          { stdout: "pipe", stderr: "pipe" },
        )
      }
      const sbsMp4Ok = existsSync(sideBySideMp4) && statSync(sideBySideMp4).size > 0
      checks.push(check("side_by_side_mp4", sbsMp4Ok, sideBySideMp4))

      if (!ownerFilm.ok) unexpectedErrors.push(ownerFilm.error ?? "owner film failed")
      if (!viewerFilm.ok) unexpectedErrors.push(viewerFilm.error ?? "viewer film failed")
      checks.push(check("recording_valid_no_hidden_errors", ownerFilm.ok && viewerFilm.ok, ownerFilm.path))

      await inspectRpc(ownerApp.socket, "quit", { confirm: true }).catch(() => undefined)
      await inspectRpc(viewerApp.socket, "quit", { confirm: true }).catch(() => undefined)

      return {
        scenario: "j2-space-collab",
        area: "collab",
        actors: ["owner", "member", "viewer"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "auth", "api", "chat", "users", "desktop"],
        servicesFake: ["email-inbox"],
        outboundMessages: 0,
        expectedErrors,
        unexpectedErrors,
        pass: checks.every((c) => c.pass) && unexpectedErrors.length === 0,
        durationMs: Math.round(performance.now() - t0),
        recording: ownerFilm.path,
        sideBySide: sideBySidePng,
        sideBySideVideo: sbsMp4Ok ? sideBySideMp4 : undefined,
        checks,
      }
    },
  },

  "j3-invite-lifecycle": {
    area: "invites",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      const owner = getActor(world, "owner")
      const checks: ScenarioCheck[] = []
      const tag = Date.now().toString(36)
      const guestEmail = `guest-${tag}@bwf.example`

      const guest = await signInViaEmailCode(ctx, guestEmail, "Guest J3")
      const badInv = await apiCall(ctx, guest.token, "POST", "/api/invites/inv_bad_000/accept")
      checks.push(check("bad_invite_rejected", badInv.status >= 400 && badInv.status < 500, `status=${badInv.status}`))

      const invRes = await apiCall(ctx, owner.token, "POST", `/api/tenants/${world.acmeTenantId}/invites`, {
        email: guestEmail,
        role: "member",
      })
      const invId = isJsonObject(invRes.json) ? asString(invRes.json.id) : ""
      checks.push(check("owner_sends_invite", invRes.ok && Boolean(invId), `status=${invRes.status}`))

      const accRes = await apiCall(ctx, guest.token, "POST", `/api/invites/${invId}/accept`)
      checks.push(check("guest_accepts_invite", accRes.ok, `status=${accRes.status}`))

      const readOk = await apiCall(ctx, guest.token, "GET", `/api/tenants/${world.acmeTenantId}/channels`)
      checks.push(check("guest_reads_space", readOk.ok, `status=${readOk.status}`))

      const rem = await apiCall(
        ctx,
        owner.token,
        "DELETE",
        `/api/tenants/${world.acmeTenantId}/members/${guest.userId}`,
      )
      checks.push(check("owner_removes_guest", rem.ok, `status=${rem.status}`))

      const readAfter = await apiCall(ctx, guest.token, "GET", `/api/tenants/${world.acmeTenantId}/channels`)
      checks.push(check("removed_access_revoked", !readAfter.ok, `status=${readAfter.status}`))

      const inboxObj = parseJsonObject(
        await (await fetch(`${ctx.mockUrl}/_mock/inbox?to=${encodeURIComponent(guestEmail)}`)).text(),
      )
      return {
        scenario: "j3-invite-lifecycle",
        area: "invites",
        actors: ["owner", "invited"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "auth", "api", "chat", "users"],
        servicesFake: ["email-inbox"],
        outboundMessages: asNumber(inboxObj.count),
        expectedErrors: ["bad invite rejected", "revoked member denied"],
        unexpectedErrors: [],
        pass: checks.every((c) => c.pass),
        durationMs: Math.round(performance.now() - t0),
        checks,
      }
    },
  },

  "j4-issue-cas": {
    area: "issues",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      const owner = getActor(world, "owner")
      const member = getActor(world, "member")
      const checks: ScenarioCheck[] = []
      const tag = Date.now().toString(36)

      const created = await apiCall(ctx, owner.token, "POST", `/t/${world.acmeTenantId}/social/issues`, {
        title: `CAS issue ${tag}`,
        projectID: world.projectId,
      })
      const createdObj = isJsonObject(created.json) ? created.json : {}
      const id = asString(createdObj.id)
      const v0 = asNumber(createdObj.version, 1)
      checks.push(check("issue_created", created.ok && Boolean(id), `v=${v0}`))

      const [r1, r2] = await Promise.all([
        apiCall(ctx, owner.token, "PATCH", `/t/${world.acmeTenantId}/social/issues/${id}`, {
          title: `CAS edit A ${tag}`,
          expectedVersion: v0,
        }),
        apiCall(ctx, member.token, "PATCH", `/t/${world.acmeTenantId}/social/issues/${id}`, {
          title: `CAS edit B ${tag}`,
          expectedVersion: v0,
        }),
      ])
      const statuses = [r1.status, r2.status].sort((a, b) => a - b)
      checks.push(
        check("exactly_one_wins_one_409", statuses[0] === 200 && statuses[1] === 409, `statuses=${statuses.join(",")}`),
      )

      const latestRes = await apiCall(ctx, member.token, "GET", `/t/${world.acmeTenantId}/social/issues/${id}`)
      const latestObj = isJsonObject(latestRes.json) ? latestRes.json : {}
      const inner = isJsonObject(latestObj.issue) ? latestObj.issue : latestObj
      const recovered = await apiCall(ctx, member.token, "PATCH", `/t/${world.acmeTenantId}/social/issues/${id}`, {
        title: `CAS recovered ${tag}`,
        expectedVersion: asNumber(inner.version, v0 + 1),
      })
      checks.push(check("loser_recovers_with_latest_version", recovered.ok, `status=${recovered.status}`))

      return {
        scenario: "j4-issue-cas",
        area: "issues",
        actors: ["owner", "member"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "api", "chat"],
        servicesFake: [],
        outboundMessages: 0,
        expectedErrors: ["409 CAS conflict"],
        unexpectedErrors: [],
        pass: checks.every((c) => c.pass),
        durationMs: Math.round(performance.now() - t0),
        checks,
      }
    },
  },

  "j5-mcp-attention": {
    area: "mcp",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      const bot = getActor(world, "agent_bot")
      const checks: ScenarioCheck[] = []

      // 1. Failure: invalid MCP bearer token returns 401
      const badMcp = await apiCall(ctx, "bwf_agent_invalid_000", "POST", "/api/mcp", {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })
      checks.push(check("bad_mcp_token_401", badMcp.status === 401, `status=${badMcp.status}`))

      // 2. Recovery: valid agent_bot token lists progressive-disclosure tools
      const listRes = await apiCall(ctx, bot.token, "POST", "/api/mcp", {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      })
      const hasDiscover = listRes.text.includes("discover_tools") && listRes.text.includes("call_tool")
      checks.push(check("mcp_tools_list_progressive", listRes.ok && hasDiscover, `status=${listRes.status}`))

      // 3. Call real list_spaces tool via MCP call_tool
      const spacesRes = await apiCall(ctx, bot.token, "POST", "/api/mcp", {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "call_tool", arguments: { name: "list_spaces", arguments: {} } },
      })
      checks.push(
        check(
          "mcp_list_spaces_sees_acme",
          spacesRes.ok && spacesRes.text.includes("Acme Labs"),
          `status=${spacesRes.status}`,
        ),
      )

      return {
        scenario: "j5-mcp-attention",
        area: "mcp",
        actors: ["agent_bot", "owner"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "api", "chat"],
        servicesFake: [],
        outboundMessages: 0,
        expectedErrors: ["invalid MCP token 401"],
        unexpectedErrors: [],
        pass: checks.every((c) => c.pass),
        durationMs: Math.round(performance.now() - t0),
        checks,
      }
    },
  },

  "j6-upload-shelf": {
    area: "media",
    async fn(ctx, { situation }) {
      const t0 = performance.now()
      const world = loadCast(ctx)
      const owner = getActor(world, "owner")
      const viewer = getActor(world, "viewer")
      const shelf = ensureUploadShelf()
      const byName = new Map(shelf.map((f) => [f.name, f.path]))
      const checks: ScenarioCheck[] = []

      const goodPath = byName.get("good.png") ?? ""
      const emptyPath = byName.get("empty.txt") ?? ""
      const corruptPath = byName.get("corrupt.png") ?? ""
      const oversizePath = byName.get("oversize.bin") ?? ""
      const disguisedPath = byName.get("disguised.png") ?? ""

      const goodUp = await uploadMediaFile(ctx, world.acmeTenantId, owner.token, goodPath, "good.png", "image/png")
      checks.push(check("good_png_uploaded", goodUp.ok && Boolean(goodUp.mediaId), `status=${goodUp.status}`))

      if (goodUp.mediaId) {
        const dl = await apiCall(ctx, viewer.token, "GET", `/t/${world.acmeTenantId}/social/media/${goodUp.mediaId}`)
        checks.push(check("viewer_downloads_uploaded_media", dl.ok && dl.text.length > 0, `status=${dl.status}`))
      }

      const viewerUp = await uploadMediaFile(ctx, world.acmeTenantId, viewer.token, goodPath, "good.png", "image/png")
      checks.push(check("viewer_upload_denied_403", viewerUp.status === 403, `status=${viewerUp.status}`))

      const emptyUp = await uploadMediaFile(ctx, world.acmeTenantId, owner.token, emptyPath, "empty.txt", "text/plain")
      checks.push(check("empty_file_rejected", emptyUp.status === 400, `status=${emptyUp.status}`))

      const corruptUp = await uploadMediaFile(
        ctx,
        world.acmeTenantId,
        owner.token,
        corruptPath,
        "corrupt.png",
        "image/png",
      )
      checks.push(check("corrupt_png_no_5xx", corruptUp.status < 500, `status=${corruptUp.status}`))

      const bigUp = await uploadMediaFile(
        ctx,
        world.acmeTenantId,
        owner.token,
        oversizePath,
        "oversize.bin",
        "application/octet-stream",
      )
      checks.push(check("oversize_file_rejected_413", bigUp.status === 413, `status=${bigUp.status}`))

      const fakeUp = await uploadMediaFile(
        ctx,
        world.acmeTenantId,
        owner.token,
        disguisedPath,
        "disguised.png",
        "image/png",
      )
      checks.push(check("disguised_file_no_5xx", fakeUp.status < 500, `status=${fakeUp.status}`))

      return {
        scenario: "j6-upload-shelf",
        area: "media",
        actors: ["owner", "viewer"],
        situation,
        version: PKG_VERSION,
        recordedAt: new Date().toISOString(),
        servicesReal: ["postgres", "api", "chat"],
        servicesFake: [],
        outboundMessages: 0,
        expectedErrors: ["viewer upload 403", "empty 400", "oversize 413"],
        unexpectedErrors: [],
        pass: checks.every((c) => c.pass),
        durationMs: Math.round(performance.now() - t0),
        checks,
      }
    },
  },
}

function parseMetaFile(filePath: string): ScenarioMeta {
  const raw = parseJsonObject(readFileSync(filePath, "utf8"))
  const checksRaw = isJsonArray(raw.checks) ? raw.checks : []
  const checks: ScenarioCheck[] = []
  for (const item of checksRaw) {
    if (!isJsonObject(item)) continue
    checks.push({ name: asString(item.name), pass: asBoolean(item.pass), detail: asString(item.detail) })
  }
  return {
    scenario: asString(raw.scenario),
    area: asString(raw.area),
    actors: asStringArray(raw.actors),
    situation: asString(raw.situation),
    version: asString(raw.version),
    recordedAt: asString(raw.recordedAt),
    servicesReal: asStringArray(raw.servicesReal),
    servicesFake: asStringArray(raw.servicesFake),
    outboundMessages: asNumber(raw.outboundMessages),
    expectedErrors: asStringArray(raw.expectedErrors),
    unexpectedErrors: asStringArray(raw.unexpectedErrors),
    pass: asBoolean(raw.pass),
    durationMs: asNumber(raw.durationMs),
    recording: asOptionalString(raw.recording),
    sideBySide: asOptionalString(raw.sideBySide),
    sideBySideVideo: asOptionalString(raw.sideBySideVideo),
    checks,
  }
}

function escapeHtml(s: string): string {
  return s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;")
}

export function writeGallery(): string {
  ensureDir(RECORDINGS_DIR)
  const metas: ScenarioMeta[] = []
  for (const file of readdirSync(RECORDINGS_DIR)
    .filter((f) => f.endsWith(".meta.json"))
    .sort()) {
    metas.push(parseMetaFile(path.join(RECORDINGS_DIR, file)))
  }

  const allActors = [
    "owner",
    "admin",
    "member",
    "viewer",
    "dual",
    "invited",
    "removed",
    "link_guest",
    "outsider",
    "agent_bot",
    "signed_out",
  ]
  const byKey = new Map<string, ScenarioMeta>()
  for (const m of metas) byKey.set(`${m.scenario}::${m.situation}`, m)
  for (const sc of Object.keys(SCENARIOS)) {
    const hasAny = metas.some((m) => m.scenario === sc)
    if (!hasAny) {
      byKey.set(`${sc}::default`, {
        scenario: sc,
        area: SCENARIOS[sc]?.area ?? "-",
        actors: [],
        situation: "gap",
        version: "",
        recordedAt: "",
        servicesReal: [],
        servicesFake: [],
        outboundMessages: 0,
        expectedErrors: [],
        unexpectedErrors: [],
        pass: false,
        durationMs: 0,
        checks: [],
      })
    }
  }

  const matrixRows = [...byKey.values()]
    .sort((a, b) => `${a.scenario}:${a.situation}`.localeCompare(`${b.scenario}:${b.situation}`))
    .map((m) => {
      const isGap = m.situation === "gap"
      const stale = !isGap && m.version !== PKG_VERSION
      const cells = allActors
        .map((a) => {
          if (isGap) return `<td class="gap">gap</td>`
          if (!m.actors.includes(a)) return `<td class="na">-</td>`
          const cls = !m.pass ? "fail" : stale ? "stale" : "pass"
          const label = !m.pass ? "FAIL" : stale ? "STALE" : "PASS"
          return `<td class="${cls}">${label}</td>`
        })
        .join("")
      const parts: string[] = []
      if (m.recording) parts.push(`<a href="${escapeHtml(path.basename(m.recording))}">mp4</a>`)
      if (m.sideBySideVideo) parts.push(`<a href="${escapeHtml(path.basename(m.sideBySideVideo))}">dual-mp4</a>`)
      if (m.sideBySide) parts.push(`<a href="${escapeHtml(path.basename(m.sideBySide))}">side-by-side</a>`)
      const media = parts.join(" ") || "-"
      return `<tr><td><b>${escapeHtml(m.scenario)}</b><br><small>${escapeHtml(m.situation)}</small></td><td>${escapeHtml(m.area)}</td><td>${media}</td>${cells}</tr>`
    })
    .join("\n")

  const details = metas
    .map(
      (
        m,
      ) => `<details><summary>${m.pass ? "PASS" : "FAIL"} ${escapeHtml(m.scenario)} (${escapeHtml(m.situation)}, v${escapeHtml(m.version)}, ${m.durationMs}ms)</summary>
<pre>${escapeHtml(JSON.stringify(m, null, 2))}</pre></details>`,
    )
    .join("\n")

  const html = `<!doctype html><html><head><meta charset="utf-8"><title>BWF Agent Recordings</title>
<style>body{font:13px/1.4 ui-monospace,monospace;background:#111;color:#eee;padding:20px}
table{border-collapse:collapse;margin:12px 0}th,td{border:1px solid #333;padding:6px 8px;text-align:left}
.pass{background:#123d23;color:#8ff0b0}.fail{background:#4a1515;color:#ff9b9b}.stale{background:#4a3b12;color:#ffd97d}.gap{background:#222;color:#888}.na{color:#555}
a{color:#7cc4ff}details{margin:6px 0;border:1px solid #2a2a2a;padding:6px}summary{cursor:pointer}</style></head><body>
<h2>BWF Agent Recordings (v${PKG_VERSION})</h2>
<table><thead><tr><th>Scenario</th><th>Area</th><th>Media</th>${allActors.map((a) => `<th>${a}</th>`).join("")}</tr></thead>
<tbody>${matrixRows}</tbody></table>
<h3>Details (expand on demand)</h3>${details}</body></html>`

  const out = path.join(RECORDINGS_DIR, "index.html")
  writeFileSync(out, html)
  return out
}

function mapChangedFilesToAreas(): string[] {
  const diffHead = Bun.spawnSync(["git", "diff", "--name-only", "origin/main...HEAD"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  const diffWork = Bun.spawnSync(["git", "diff", "--name-only"], { cwd: REPO_ROOT, stdout: "pipe", stderr: "pipe" })
  const diffStaged = Bun.spawnSync(["git", "diff", "--name-only", "--cached"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  const untracked = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  })
  const files = [
    ...diffHead.stdout.toString().split("\n"),
    ...diffWork.stdout.toString().split("\n"),
    ...diffStaged.stdout.toString().split("\n"),
    ...untracked.stdout.toString().split("\n"),
  ].filter(Boolean)
  const areas = new Set<string>()
  for (const f of files) {
    if (f.startsWith("services/auth/")) areas.add("auth")
    if (f.startsWith("services/chat/src/media")) areas.add("media")
    if (f.startsWith("services/chat/src/issue")) areas.add("issues")
    if (f.startsWith("services/api/src/invite") || f.startsWith("services/api/src/handlers")) areas.add("invites")
    if (f.startsWith("services/api/src/mcp") || f.startsWith("packages/core/src/mcp")) areas.add("mcp")
    if (
      f.startsWith("packages/desktop/") ||
      f.startsWith("packages/core/") ||
      f.startsWith("packages/schema/") ||
      f.startsWith("services/chat/") ||
      f.startsWith("services/api/") ||
      f.startsWith("services/users/") ||
      f.startsWith("services/ai/")
    ) {
      areas.add("collab")
    }
    if (f.startsWith("script/agent/")) areas.add("mcp")
  }
  return [...areas]
}

async function runWithLogGate(ctx: CopyContext, id: string, situation: string): Promise<ScenarioMeta> {
  const entry = SCENARIOS[id]
  if (!entry) throw new AgentError(`Unknown scenario "${id}"`, "Run: bun run agent prove list")
  const offsets = snapshotServiceLogs(ctx)
  const meta = await entry.fn(ctx, { situation })
  const logErrors = scanServiceLogErrors(ctx, offsets)
  if (logErrors.length === 0) return meta
  return {
    ...meta,
    unexpectedErrors: [...meta.unexpectedErrors, ...logErrors],
    pass: false,
    checks: [...meta.checks, check("zero_service_5xx_or_panics", false, logErrors.join("; "))],
  }
}

export async function handleProveCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "prove: replay scenarios, capture recordings + sidecars, build gallery",
        "  list                                      list scenarios and areas",
        "  run [scenario|area|--all] [--isolated]    replay and print failures",
        "  compare <scenario> [--label before|after] capture labelled before/after recording",
        "  affected [--if-running]                   replay scenarios for files changed vs origin/main",
        "  matrix <scenario> <sit1;sit2>             run one scenario across situations",
        "  gallery                                   regenerate recordings/index.html",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "prove")

  if (sub === "compare") {
    const scName = args[1] ?? "j2-space-collab"
    const labelIdx = args.indexOf("--label")
    const label = (labelIdx >= 0 ? args[labelIdx + 1] : undefined) ?? "after"
    const meta = await runWithLogGate(ctx, scName, "theme=dark,size=default")
    const labelled: ScenarioMeta = { ...meta, situation: `${label}:${meta.situation}` }
    ensureDir(RECORDINGS_DIR)
    const outMeta = path.join(RECORDINGS_DIR, `${scName}-${label}.meta.json`)
    writeFileSync(outMeta, JSON.stringify(labelled, null, 2))
    const gallery = writeGallery()
    emitOutput({ label, pass: labelled.pass, recording: labelled.recording, meta: outMeta, gallery }, opts.json, [
      `${labelled.pass ? "PASS" : "FAIL"} compare[${label}] ${scName} (${labelled.durationMs}ms) ${labelled.recording ?? ""}`,
      `gallery=${gallery}`,
    ])
    if (!labelled.pass) process.exit(1)
    return
  }

  if (sub === "list") {
    const rows = Object.entries(SCENARIOS).map(([id, s]) => ({ id, area: s.area }))
    emitOutput(
      rows,
      opts.json,
      rows.map((r) => `${r.id.padEnd(22)} ${r.area}`),
    )
    return
  }

  if (sub === "gallery") {
    const out = writeGallery()
    emitOutput({ gallery: out }, opts.json, [`gallery=${out}`])
    return
  }

  if (sub === "affected") {
    if (args.includes("--if-running")) {
      const st = await statusCopy(ctx)
      if (!st.running) {
        emitOutput({ skipped: true, reason: "copy not running" }, opts.json, ["affected: skipped (copy not running)"])
        return
      }
    }
    const areas = mapChangedFilesToAreas()
    if (areas.length === 0) {
      emitOutput({ areas: [], skipped: true }, opts.json, ["affected: 0 scenario areas touched"])
      return
    }
    const selected = Object.keys(SCENARIOS).filter((id) => areas.includes(SCENARIOS[id]?.area ?? ""))
    const results: ScenarioMeta[] = []
    for (const id of selected) {
      const meta = await runWithLogGate(ctx, id, "theme=dark,size=default")
      ensureDir(RECORDINGS_DIR)
      writeFileSync(path.join(RECORDINGS_DIR, `${id}.meta.json`), JSON.stringify(meta, null, 2))
      results.push(meta)
    }
    const gallery = writeGallery()
    const failed = results.filter((r) => !r.pass)
    emitOutput(
      { areas, total: results.length, failed: failed.map((f) => f.scenario), gallery },
      opts.json,
      failed.length === 0
        ? [`PASS affected (${areas.join(",")}) ${results.length}/${results.length}`]
        : [`FAIL affected: ${failed.map((f) => f.scenario).join(", ")}`],
    )
    if (failed.length > 0) process.exit(1)
    return
  }

  if (sub === "matrix") {
    const scName = args[1] ?? "j2-space-collab"
    const sits = (args[2] ?? "theme=dark,size=default;theme=light,size=compact").split(";")
    const entry = SCENARIOS[scName]
    if (!entry) throw new AgentError(`Unknown scenario "${scName}"`, "Run: bun run agent prove list")
    const results: ScenarioMeta[] = []
    for (const sit of sits) {
      const meta = await runWithLogGate(ctx, scName, sit)
      ensureDir(RECORDINGS_DIR)
      const slug = `${scName}-${sit.replace(/[^a-z0-9_-]/gi, "_")}`
      writeFileSync(path.join(RECORDINGS_DIR, `${slug}.meta.json`), JSON.stringify(meta, null, 2))
      results.push(meta)
    }
    const gallery = writeGallery()
    const failed = results.filter((r) => !r.pass)
    emitOutput({ total: results.length, failed: failed.length, gallery, results }, opts.json, [
      ...results.map((r) => `${r.pass ? "PASS" : "FAIL"} ${r.scenario} [${r.situation}] (${r.durationMs}ms)`),
      `gallery=${gallery}`,
    ])
    if (failed.length > 0) process.exit(1)
    return
  }

  if (sub === "run") {
    const target = args[1] && !args[1].startsWith("--") ? args[1] : "--all"
    const isolated = args.includes("--isolated")
    const selected =
      target === "--all"
        ? Object.keys(SCENARIOS)
        : Object.keys(SCENARIOS).filter((id) => id === target || SCENARIOS[id]?.area === target)
    if (selected.length === 0) throw new AgentError(`No scenarios match "${target}"`, "Run: bun run agent prove list")

    const results: ScenarioMeta[] = []
    for (const id of selected) {
      const entry = SCENARIOS[id]
      if (!entry) continue
      let runCtx = ctx
      if (isolated) {
        runCtx = getCopyContext(`prove-${id.slice(0, 12)}`, opts.env)
        await startCopy(runCtx, { seed: true })
      }
      try {
        const meta = await runWithLogGate(runCtx, id, "theme=dark,size=default")
        ensureDir(RECORDINGS_DIR)
        writeFileSync(path.join(RECORDINGS_DIR, `${id}.meta.json`), JSON.stringify(meta, null, 2))
        results.push(meta)
      } finally {
        if (isolated) await stopCopy(runCtx)
      }
    }
    const gallery = writeGallery()
    const failed = results.filter((r) => !r.pass)
    emitOutput(
      { total: results.length, passed: results.length - failed.length, failed: failed.map((f) => f.scenario), gallery },
      opts.json,
      failed.length === 0
        ? [`PASS ${results.length}/${results.length} scenarios`, `gallery=${gallery}`]
        : [
            `FAIL ${failed.length}/${results.length}:`,
            ...failed.flatMap((f) => [
              `  ${f.scenario}: ${f.checks
                .filter((c) => !c.pass)
                .map((c) => `${c.name}(${c.detail})`)
                .join(", ")}`,
            ]),
            `gallery=${gallery}`,
          ],
    )
    if (failed.length > 0) process.exit(1)
    return
  }

  throw new AgentError(`Unknown prove subcommand "${sub}"`, "Run: bun run agent prove")
}
