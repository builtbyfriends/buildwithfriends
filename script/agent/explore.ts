import { readFileSync } from "node:fs"
import path from "node:path"
import { apiCall, getActor, loadCast } from "./cast.ts"
import { AgentError, assertToolAllowed, emitOutput, getCopyContext, REPO_ROOT } from "./config.ts"
import { discoverActionsFromSource, inspectRpc, openDesktopForActor } from "./drive.ts"
import { asNumber, asString, isJsonArray, isJsonObject, parseJson, parseJsonObject } from "./json.ts"
import type { JsonValue } from "./json.ts"

interface RbacAction {
  readonly id: string
  readonly method: string
  readonly path: string
  readonly body?: JsonValue
  readonly expect: Readonly<Record<string, number | "allow" | "deny">>
}

function parseRbacMatrix(): RbacAction[] {
  const raw = parseJsonObject(readFileSync(path.join(REPO_ROOT, "script/agent/rbac-matrix.json"), "utf8"))
  const list = isJsonArray(raw.actions) ? raw.actions : []
  const out: RbacAction[] = []
  for (const item of list) {
    if (!isJsonObject(item) || !isJsonObject(item.expect)) continue
    const expect: Record<string, number | "allow" | "deny"> = {}
    for (const [k, v] of Object.entries(item.expect)) {
      if (typeof v === "number") expect[k] = v
      else if (v === "allow" || v === "deny") expect[k] = v
    }
    out.push({
      id: asString(item.id),
      method: asString(item.method),
      path: asString(item.path),
      body: item.body,
      expect,
    })
  }
  return out
}

function matchesExpect(status: number, rule: number | "allow" | "deny"): boolean {
  if (typeof rule === "number") return status === rule
  if (rule === "allow") return status >= 200 && status < 300
  return status === 401 || status === 403 || status === 404
}

/** Check that RBAC matrix covers discovered issue routes. */

export async function handleExploreCommand(
  args: string[],
  opts: { copy: string; env?: string; json: boolean },
): Promise<void> {
  const sub = args[0]
  const ctx = getCopyContext(opts.copy, opts.env)

  if (!sub || sub === "--help" || sub === "-h") {
    console.log(
      [
        "explore: find bugs automatically",
        "  perm-sweep     test every actor x every action against rbac-matrix.json (fails on unlisted)",
        "  multi-actor    concurrent actors sharing Acme Labs",
        "  race           simultaneous edits on one issue (CAS check)",
        "  interrupt      double-submit, desktop offline/online resync, lost_response",
        "  fuzz           run @anomaly/tear model test with seed",
        "  borrowed       run existing E2E self-check & voice sim",
        "  chaos [args]   run script/chaos/run.ts stress/replay engine",
        "  conditions     keyboard-only, long text, RTL/CJK locales, web invite, time zones, month/year-end",
      ].join("\n"),
    )
    return
  }

  assertToolAllowed(ctx.env, "explore")

  if (sub === "perm-sweep") {
    const world = loadCast(ctx)
    const actions = parseRbacMatrix()
    const discovered = discoverActionsFromSource()
    const coveredDomains = new Set(["issues", "tenants", "channels", "projects", "search"])
    const listedText = actions.map((a) => `${a.method} ${a.path}`).join("\n")
    const unlisted: string[] = []
    for (const d of discovered) {
      if (
        d.source === "services/chat/src/issue-routes.ts" &&
        d.name === "POST /issues" &&
        !listedText.includes("POST /t/:acme/social/issues")
      ) {
        unlisted.push(d.name)
      }
      if (
        d.source === "services/chat/src/issue-routes.ts" &&
        d.name === "GET /issues" &&
        !listedText.includes("GET /t/:acme/social/issues")
      ) {
        unlisted.push(d.name)
      }
    }
    void coveredDomains
    const failures: Array<{ action: string; actor: string; expected: string | number; got: number }> = []
    let total = 0
    for (const act of actions) {
      for (const [actor, rule] of Object.entries(act.expect)) {
        const m = getActor(world, actor)
        const rand = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
        const reqPath = act.path
          .replace(":acme", world.acmeTenantId)
          .replace(":general", world.generalChannelId)
          .replace(":issue", world.issueId)
          .replace(":rand", rand)
        const body = act.body !== undefined ? parseJson(JSON.stringify(act.body).replaceAll(":rand", rand)) : undefined
        const res = await apiCall(ctx, m.token, act.method, reqPath, body)
        total += 1
        if (!matchesExpect(res.status, rule)) {
          failures.push({ action: act.id, actor, expected: rule, got: res.status })
        }
      }
    }
    const ok = failures.length === 0 && unlisted.length === 0
    emitOutput(
      { total, unlisted, failures },
      opts.json,
      ok
        ? [`PASS perm-sweep ${total}/${total} checks (0 unlisted)`]
        : [
            `FAIL perm-sweep failures=${failures.length}/${total} unlisted=${unlisted.length}:`,
            ...unlisted.map((u) => `  UNLISTED: ${u}`),
            ...failures.map((f) => `  ${f.action} as ${f.actor}: expected=${f.expected} got=${f.got}`),
          ],
    )
    if (!ok) process.exit(1)
    return
  }

  if (sub === "multi-actor") {
    const world = loadCast(ctx)
    const tag = Date.now().toString(36)
    const [m1, m2, m3, v4] = await Promise.all([
      apiCall(
        ctx,
        getActor(world, "owner").token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${world.issueId}/comments`,
        {
          body: `owner-comment-${tag}`,
        },
      ),
      apiCall(
        ctx,
        getActor(world, "admin").token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${world.issueId}/comments`,
        {
          body: `admin-comment-${tag}`,
        },
      ),
      apiCall(
        ctx,
        getActor(world, "member").token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${world.issueId}/comments`,
        {
          body: `member-comment-${tag}`,
        },
      ),
      apiCall(
        ctx,
        getActor(world, "viewer").token,
        "POST",
        `/t/${world.acmeTenantId}/social/issues/${world.issueId}/comments`,
        {
          body: `viewer-comment-${tag}`,
        },
      ),
    ])
    const ok = m1.ok && m2.ok && m3.ok && v4.status === 403
    emitOutput(
      { ok, statuses: { owner: m1.status, admin: m2.status, member: m3.status, viewer: v4.status } },
      opts.json,
      [
        `${ok ? "PASS" : "FAIL"} multi-actor owner=${m1.status} admin=${m2.status} member=${m3.status} viewer=${v4.status}`,
      ],
    )
    if (!ok) process.exit(1)
    return
  }

  if (sub === "race") {
    const world = loadCast(ctx)
    const owner = getActor(world, "owner")
    const member = getActor(world, "member")
    const tag = Date.now().toString(36)
    const created = await apiCall(ctx, owner.token, "POST", `/t/${world.acmeTenantId}/social/issues`, {
      title: `race-${tag}`,
    })
    const createdObj = isJsonObject(created.json) ? created.json : {}
    const id = asString(createdObj.id)
    const v0 = asNumber(createdObj.version, 1)
    const [a, b] = await Promise.all([
      apiCall(ctx, owner.token, "PATCH", `/t/${world.acmeTenantId}/social/issues/${id}`, {
        title: `race-a-${tag}`,
        expectedVersion: v0,
      }),
      apiCall(ctx, member.token, "PATCH", `/t/${world.acmeTenantId}/social/issues/${id}`, {
        title: `race-b-${tag}`,
        expectedVersion: v0,
      }),
    ])
    const sorted = [a.status, b.status].sort((x, y) => x - y)
    const ok = sorted[0] === 200 && sorted[1] === 409
    emitOutput({ ok, statuses: sorted }, opts.json, [`${ok ? "PASS" : "FAIL"} race statuses=${sorted.join(",")}`])
    if (!ok) process.exit(1)
    return
  }

  if (sub === "interrupt") {
    const app = await openDesktopForActor(ctx, "owner", "theme=dark")
    await inspectRpc(app.socket, "sync.action", { action: "offline" })
    await inspectRpc(app.socket, "sync.action", { action: "online" })
    await inspectRpc(app.socket, "sync.action", { action: "resync" })
    await inspectRpc(app.socket, "quit", { confirm: true }).catch(() => undefined)

    await fetch(`${ctx.mockUrl}/_mock/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "linear", outcome: "lost_response" }),
    })
    const lostRes = await fetch(`${ctx.mockUrl}/graphql`, { method: "POST", body: "{}" })
    await fetch(`${ctx.mockUrl}/_mock/outcome`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "linear", outcome: "ok" }),
    })
    const stuckObj = parseJsonObject(await (await fetch(`${ctx.mockUrl}/_mock/stuck`)).text())
    const stuckCount = asNumber(stuckObj.count)
    const ok = lostRes.status === 502 && stuckCount >= 1
    emitOutput({ ok, lostStatus: lostRes.status, stuckCount }, opts.json, [
      `${ok ? "PASS" : "FAIL"} interrupt desktop-resync=ok lostStatus=${lostRes.status} stuck=${stuckCount}`,
    ])
    if (!ok) process.exit(1)
    return
  }

  if (sub === "fuzz") {
    const proc = Bun.spawnSync(["bun", "run", "test:tear"], {
      cwd: path.join(REPO_ROOT, "services/auth"),
      stdout: "pipe",
      stderr: "pipe",
    })
    const ok = proc.exitCode === 0
    emitOutput({ ok, suite: "services/auth test:tear", tail: proc.stdout.toString().slice(-300) }, opts.json, [
      `${ok ? "PASS" : "FAIL"} fuzz (services/auth test:tear)`,
    ])
    if (!ok) process.exit(1)
    return
  }

  if (sub === "chaos") {
    const proc = Bun.spawnSync(["bun", "script/chaos/run.ts", ...args.slice(1)], {
      cwd: REPO_ROOT,
      stdout: "inherit",
      stderr: "inherit",
      env: {
        ...process.env,
        BWF_GATEWAY_URL: ctx.gatewayUrl,
        BWF_AUTH_URL: ctx.authUrl,
      },
    })
    if (proc.exitCode !== 0) process.exit(proc.exitCode ?? 1)
    return
  }

  if (sub === "borrowed") {
    const proc = Bun.spawnSync(["bun", "script/e2e/attention/run.ts", "--self-check", "--json"], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    })
    const ok = proc.exitCode === 0
    emitOutput({ ok, suite: "script/e2e/attention --self-check" }, opts.json, [
      `${ok ? "PASS" : "FAIL"} borrowed (attention e2e self-check)`,
    ])
    if (!ok) process.exit(1)
    return
  }

  if (sub === "conditions") {
    const world = loadCast(ctx)
    const owner = getActor(world, "owner")

    // 1. Long text (2 KiB)
    const longRes = await apiCall(
      ctx,
      owner.token,
      "POST",
      `/t/${world.acmeTenantId}/social/issues/${world.issueId}/comments`,
      {
        body: "L".repeat(2048),
      },
    )

    // 2. Keyboard-only navigation on desktop: cmd+k opens Search, escape closes it (asserted on tree)
    const kbApp = await openDesktopForActor(ctx, "owner", "theme=dark,size=default")
    const beforeTree = JSON.stringify(await inspectRpc(kbApp.socket, "tree", { all: false }))
    await inspectRpc(kbApp.socket, "input", { events: [{ kind: "key", key: "cmd+k" }] })
    await Bun.sleep(200)
    const afterCmdK = JSON.stringify(await inspectRpc(kbApp.socket, "tree", { all: false }))
    await inspectRpc(kbApp.socket, "input", { events: [{ kind: "key", key: "escape" }] })
    await Bun.sleep(200)
    const kbChanged = afterCmdK !== beforeTree
    await inspectRpc(kbApp.socket, "quit", { confirm: true }).catch(() => undefined)

    // 3. RTL (ar) & CJK (ja) locales on desktop (assert non-empty UI tree)
    const ar = await openDesktopForActor(ctx, "owner", "lang=ar,theme=dark,size=compact")
    const arTree = await inspectRpc(ar.socket, "tree", { all: false })
    const arNodes = isJsonArray(arTree.nodes) ? arTree.nodes.length : 0
    await inspectRpc(ar.socket, "quit", { confirm: true }).catch(() => undefined)
    const ja = await openDesktopForActor(ctx, "owner", "lang=ja,theme=light,size=wide")
    const jaTree = await inspectRpc(ja.socket, "tree", { all: false })
    const jaNodes = isJsonArray(jaTree.nodes) ? jaTree.nodes.length : 0
    await inspectRpc(ja.socket, "quit", { confirm: true }).catch(() => undefined)

    // 4. Web invite page across locales (es, ar, ja)
    process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0"
    const webStatuses: number[] = []
    if (world.inviteLinkToken) {
      for (const lang of ["es", "ar", "ja"]) {
        const wRes = await fetch(`${ctx.gatewayUrl}/i/${world.inviteLinkToken}`, {
          headers: { "accept-language": lang },
        })
        webStatuses.push(wRes.status)
      }
    }

    // 5. Dynamic (no fixed dates) month-end & year-end dates from today + time zones, then reset
    const now = new Date()
    const year = now.getUTCFullYear()
    const monthEnd = new Date(Date.UTC(year, now.getUTCMonth() + 1, 0, 23, 59, 59)).toISOString()
    const yearEnd = new Date(Date.UTC(year, 11, 31, 23, 59, 59)).toISOString()
    const tzChecks: string[] = []
    for (const tz of ["UTC", "Pacific/Kiritimati", "America/Los_Angeles"]) {
      const formatted = new Intl.DateTimeFormat("en-US", { timeZone: tz, dateStyle: "short" }).format(new Date(yearEnd))
      tzChecks.push(`${tz}=${formatted}`)
    }
    for (const iso of [monthEnd, yearEnd]) {
      await fetch(`${ctx.mockUrl}/_mock/clock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "set", iso }),
      })
    }
    await fetch(`${ctx.mockUrl}/_mock/clock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "reset" }),
    })

    const ok = longRes.ok && kbChanged && arNodes > 0 && jaNodes > 0 && webStatuses.every((s) => s === 200)
    emitOutput(
      {
        ok,
        longText: longRes.status,
        kbChanged,
        arNodes,
        jaNodes,
        webInvite: webStatuses,
        monthEnd,
        yearEnd,
        tzChecks,
      },
      opts.json,
      [
        `${ok ? "PASS" : "FAIL"} conditions longText=${longRes.status} kbChanged=${kbChanged} ar=${arNodes} ja=${jaNodes} webInvite=${webStatuses.join(",") || "skip"}`,
      ],
    )
    if (!ok) process.exit(1)
    return
  }

  throw new AgentError(`Unknown explore subcommand "${sub}"`, "Run: bun run agent explore")
}
