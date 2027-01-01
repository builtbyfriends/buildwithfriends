import { AttentionMcp } from "@bwf/core/attention/mcp"
import { SecretBrowserBroker } from "./secret/browser-broker.js"
import { SecretVault } from "@bwf/core/secret/service"
import type { IntakeSpec, SecretActor, SecretVaultService } from "@bwf/core/secret/service"
import { handleBaseUrlReverseProxy } from "terces/gateway"
import { Secret } from "@bwf/schema/secret"
import { Tenant } from "@bwf/schema/tenant"
import { Option, Schema } from "effect"
import { escapeHtml } from "./html.js"
import type { UpstreamTargets } from "./gateway.js"
import { asRecord } from "./mcp/context.js"
import type { McpArgs } from "./mcp/context.js"

const decodeSecretID = Schema.decodeUnknownOption(Secret.ID)
const decodeGrantID = Schema.decodeUnknownOption(Secret.GrantID)
const decodeKind = Schema.decodeUnknownOption(Secret.Kind)
const decodeScope = Schema.decodeUnknownOption(Secret.Scope)
const decodeAlgorithm = Schema.decodeUnknownOption(Secret.PqAlgorithm)
const decodeStrategy = Schema.decodeUnknownOption(Secret.RotationStrategy)
const decodeTenantID = Schema.decodeUnknownOption(Tenant.ID)

const SECRET_TOOL_SCOPES: Readonly<Record<string, string>> = {
  secret_find: "secrets:discover",
  config_get: "secrets:discover",
  config_set: "secrets:generate",
  secret_generate: "secrets:generate",
  secret_request_input: "secrets:generate",
  secret_app_complete_intake: "secrets:generate",
  secret_bind_sandbox: "secrets:bind",
  secret_share: "secrets:share",
  secret_rotate: "secrets:rotate",
  secret_audit: "secrets:discover",
}

const recentInboxCodes: Array<SecretBrowserBroker.ExtractedAuthCode> = []

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  })
}

export function tokenAllowsSecretTool(rawScopes: string | ReadonlyArray<string>, toolName: string): boolean {
  const required = SECRET_TOOL_SCOPES[toolName]
  if (!required) return true
  const list = typeof rawScopes === "string" ? rawScopes.split(/[,\s]+/u) : rawScopes
  const scopes = list.map((s) => s.trim().toLowerCase()).filter(Boolean)
  if (scopes.length === 0) return false
  if (
    scopes.includes("*") ||
    scopes.includes("full") ||
    scopes.includes("secrets:*") ||
    scopes.includes("mcp") ||
    scopes.includes("mcp:attention")
  ) {
    return true
  }
  return scopes.includes(required)
}

const RFC9110_HEADER_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u
const FORBIDDEN_INJECTION_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "upgrade",
  "cookie",
  "te",
  "trailer",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-real-ip",
])

function parseInjection(raw: unknown): Secret.Injection {
  const rec = asRecord(raw)
  if (!rec || typeof rec.mode !== "string") {
    return { mode: "header", name: "Authorization", prefix: "Bearer " }
  }
  if (rec.mode === "header" && typeof rec.name === "string" && rec.name.trim()) {
    const name = rec.name.trim()
    const lower = name.toLowerCase()
    if (!RFC9110_HEADER_TOKEN.test(name) || FORBIDDEN_INJECTION_HEADERS.has(lower) || lower.startsWith("cf-")) {
      throw new Error(`Invalid injection header name: "${name}".`)
    }
    const prefix = typeof rec.prefix === "string" ? rec.prefix : undefined
    if (prefix !== undefined && /[\r\n\0]/u.test(prefix)) {
      throw new Error("Invalid injection header prefix.")
    }
    return {
      mode: "header",
      name,
      ...(prefix !== undefined ? { prefix } : null),
    }
  }
  if (rec.mode === "basic" && typeof rec.username === "string" && rec.username.trim()) {
    const username = rec.username.trim()
    if (/[:\r\n\0]/u.test(username)) {
      throw new Error("Invalid basic auth username.")
    }
    return { mode: "basic", username }
  }
  if (rec.mode === "browser_form" && typeof rec.login_url === "string" && typeof rec.username === "string") {
    return { mode: "browser_form", loginURL: rec.login_url, username: rec.username }
  }
  if (rec.mode === "signing_oracle") {
    const algo = rec.algorithm === "ml-kem-768" || rec.algorithm === "ed25519" ? rec.algorithm : "ml-dsa-65"
    return { mode: "signing_oracle", algorithm: algo }
  }
  return { mode: "none" }
}

function parseRotation(raw: unknown): Secret.Rotation | string {
  const rec = asRecord(raw)
  if (!rec) return "rotation object is required (provider, management_url, strategy, cadence_days)."
  const provider = typeof rec.provider === "string" ? rec.provider.trim() : ""
  const managementURL =
    typeof rec.management_url === "string"
      ? rec.management_url.trim()
      : typeof rec.managementURL === "string"
        ? rec.managementURL.trim()
        : ""
  const strategyOpt = decodeStrategy(rec.strategy)
  const cadenceDays =
    typeof rec.cadence_days === "number" ? rec.cadence_days : typeof rec.cadenceDays === "number" ? rec.cadenceDays : 90
  if (!provider || !managementURL || Option.isNone(strategyOpt)) {
    return "rotation requires provider, management_url, and strategy (auto_api | auto_internal | manual_guided)."
  }
  const externalID =
    typeof rec.external_id === "string"
      ? rec.external_id
      : typeof rec.externalID === "string"
        ? rec.externalID
        : undefined
  const apiEndpoint =
    typeof rec.api_endpoint === "string"
      ? rec.api_endpoint
      : typeof rec.apiEndpoint === "string"
        ? rec.apiEndpoint
        : undefined
  return {
    provider,
    managementURL,
    strategy: strategyOpt.value,
    cadenceDays,
    ...(externalID ? { externalID } : null),
    ...(apiEndpoint ? { apiEndpoint } : null),
  }
}

export function renderSecretIntakeHtml(input: {
  readonly token?: string
  readonly spec?: IntakeSpec
  readonly submitURL?: string
  readonly mode: "intake" | "share" | "rotation"
}): string {
  const title =
    input.mode === "intake"
      ? `Blind Secret Intake${input.spec ? ` — ${input.spec.name}` : ""}`
      : input.mode === "share"
        ? "BWF Secret Sharing (Email-Addressed)"
        : "BWF Rotation & Offboarding Queue"

  const initialData = JSON.stringify({
    mode: input.mode,
    token: input.token ?? null,
    submitURL: input.submitURL ?? null,
    spec: input.spec ?? null,
  }).replaceAll("<", String.raw`\u003c`)

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    :root { color-scheme: dark; }
    body {
      margin: 0;
      font-family: var(--font-sans, ui-sans-serif, system-ui, -apple-system, sans-serif);
      background: var(--color-background-primary, #0e1015);
      color: var(--color-text-primary, #e8ecf2);
      padding: 16px;
    }
    .card {
      max-width: 560px;
      margin: 0 auto;
      background: var(--color-background-secondary, #161922);
      border: 1px solid var(--color-border-primary, #262b38);
      border-radius: 12px;
      padding: 18px;
    }
    h1 { font-size: 15px; margin: 0 0 10px; font-weight: 600; }
    .badge {
      display: inline-block;
      font-size: 11px;
      padding: 2px 8px;
      border-radius: 999px;
      background: var(--color-background-info, #1e293b);
      color: var(--color-text-info, #7dd3fc);
      margin-bottom: 10px;
    }
    .meta {
      background: var(--color-background-tertiary, #10131a);
      border: 1px solid var(--color-border-secondary, #222736);
      border-radius: 8px;
      padding: 10px 12px;
      margin-bottom: 14px;
      font-size: 13px;
      display: grid;
      gap: 6px;
    }
    .meta div { display: flex; gap: 10px; align-items: baseline; }
    .meta span { color: var(--color-text-secondary, #8c96ab); min-width: 105px; flex-shrink: 0; }
    code { font-family: ui-monospace, SFMono-Regular, monospace; color: var(--color-text-success, #86efac); word-break: break-all; }
    a { color: var(--color-text-info, #7dd3fc); word-break: break-all; }
    label { display: block; font-size: 12px; color: var(--color-text-secondary, #a3adc2); margin-bottom: 6px; }
    input {
      width: 100%;
      box-sizing: border-box;
      padding: 9px 12px;
      border-radius: 8px;
      border: 1px solid var(--color-border-primary, #2f3647);
      background: var(--color-background-primary, #0b0d12);
      color: var(--color-text-primary, #f8fafc);
      font-family: ui-monospace, monospace;
    }
    .actions { display: flex; gap: 10px; margin-top: 12px; }
    button { flex: 1; padding: 9px 12px; border-radius: 8px; border: 0; font-weight: 600; cursor: pointer; font-size: 13px; }
    button.primary { background: #3b82f6; color: #fff; }
    button.secondary { background: var(--color-background-tertiary, #262b38); color: var(--color-text-primary, #e2e8f0); }
    .status { margin-top: 12px; font-size: 13px; color: var(--color-text-secondary, #94a3b8); }
    .status.ok { color: var(--color-text-success, #86efac); }
    .status.err { color: var(--color-text-danger, #fca5a5); }
    .hidden { display: none; }
  </style>
</head>
<body>
  <div class="card">
    <div id="surface-badge" class="badge">Zero-Exposure Vault Boundary</div>
    <h1 id="title">${escapeHtml(title)}</h1>
    <div id="meta" class="meta"></div>
    <div id="intake-form" class="hidden">
      <label for="secret-value">Secret value (sealed directly in vault — never enters LLM chat)</label>
      <input id="secret-value" name="value" type="password" autocomplete="off" spellcheck="false" placeholder="Paste secret or click Generate Post-Quantum Secret" />
      <div class="actions">
        <button type="button" id="btn-save" class="primary">Save Secret Blindly</button>
        <button type="button" id="btn-generate" class="secondary">Generate Post-Quantum Secret</button>
      </div>
    </div>
    <div id="status" class="status"></div>
  </div>
  <script>
    const state = ${initialData};
    const isMcpApp = window.parent !== window;
    let rpcSeq = 1;
    const pending = new Map();

    function rpcCall(method, params) {
      const id = rpcSeq++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
      });
    }

    function rpcNotify(method, params) {
      window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
    }

    function reportHeight() {
      if (!isMcpApp) return;
      rpcNotify('ui/notifications/size-changed', { height: document.documentElement.scrollHeight + 8 });
    }

    function applyHostContext(ctx) {
      if (!ctx) return;
      if (ctx.theme) document.documentElement.style.colorScheme = ctx.theme;
      if (ctx.styles && ctx.styles.variables) {
        for (const [k, v] of Object.entries(ctx.styles.variables)) {
          document.documentElement.style.setProperty(k, v);
        }
      }
    }

    function esc(s) {
      return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }

    function render() {
      const metaEl = document.getElementById('meta');
      const formEl = document.getElementById('intake-form');
      const titleEl = document.getElementById('title');
      const badgeEl = document.getElementById('surface-badge');
      badgeEl.textContent = isMcpApp ? 'MCP App · Zero-Exposure Vault' : 'Zero-Exposure Vault Boundary';

      if (state.mode === 'intake' && state.spec) {
        titleEl.textContent = 'Blind Secret Intake — ' + state.spec.name;
        const hosts = (state.spec.allowedHosts || []).join(', ');
        const mgmt = state.spec.rotation ? String(state.spec.rotation.managementURL || '') : '';
        const safeMgmt = mgmt.startsWith('https://') || mgmt.startsWith('http://') ? mgmt : '';
        const mgmtHtml = safeMgmt
          ? '<a href="' + esc(safeMgmt) + '" target="_blank" rel="noreferrer">' + esc(safeMgmt) + '</a>'
          : '<code>' + esc(mgmt) + '</code>';
        metaEl.innerHTML =
          '<div><span>Name</span><code>' + esc(state.spec.name) + '</code></div>' +
          '<div><span>Kind</span><code>' + esc(state.spec.kind) + '</code></div>' +
          '<div><span>Allowed Hosts</span><code>' + esc(hosts) + '</code></div>' +
          '<div><span>Rotation URL</span>' + mgmtHtml + '</div>';
        formEl.classList.remove('hidden');
      } else if (state.structured) {
        metaEl.innerHTML = '<div><span>Summary</span><code>' + esc(JSON.stringify(state.structured)) + '</code></div>';
        formEl.classList.add('hidden');
      } else {
        metaEl.innerHTML = '<div><span>Status</span><code>Waiting for tool result...</code></div>';
        formEl.classList.add('hidden');
      }
      reportHeight();
    }

    window.addEventListener('message', (event) => {
      if (event.source !== window.parent) return
      const msg = event.data;
      if (!msg || msg.jsonrpc !== '2.0') return;
      if (msg.id && pending.has(msg.id)) {
        const entry = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || 'MCP App RPC error'));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'ui/notifications/host-context-changed') {
        applyHostContext(msg.params);
      }
      if (msg.method === 'ui/notifications/tool-result') {
        const sc = msg.params && msg.params.structuredContent;
        if (sc) {
          state.structured = sc;
          if (sc.token) state.token = sc.token;
          if (sc.spec) {
            state.mode = 'intake';
            state.spec = sc.spec;
          }
          render();
        }
      }
    });

    async function submitIntake(actionMode) {
      const inputEl = document.getElementById('secret-value');
      const statusEl = document.getElementById('status');
      statusEl.textContent = 'Sealing secret inside vault...';
      statusEl.className = 'status';
      const payload = actionMode === 'generate'
        ? { generate_algorithm: 'csprng-256-base64url' }
        : { value: inputEl.value };

      try {
        let data;
        if (isMcpApp) {
          const res = await rpcCall('tools/call', {
            name: 'secret_app_complete_intake',
            arguments: { token: state.token, ...payload },
          });
          data = res.structuredContent || JSON.parse(res.content[0].text);
        } else {
          const res = await fetch(state.submitURL, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(payload),
          });
          data = await res.json();
          if (!res.ok) throw new Error(data.message || ('HTTP ' + res.status));
        }
        inputEl.value = '';
        statusEl.textContent = 'Sealed & verified: ' + data.metadata.ref + ' (agent only sees this handle)';
        statusEl.className = 'status ok';
        if (isMcpApp) {
          rpcNotify('ui/notifications/model-context-updated', {
            content: [{ type: 'text', text: 'Sealed secret ' + data.metadata.name + ' (' + data.metadata.ref + ').' }],
          });
        }
      } catch (err) {
        statusEl.textContent = 'Error: ' + (err && err.message ? err.message : String(err));
        statusEl.className = 'status err';
      }
      reportHeight();
    }

    document.getElementById('btn-save').addEventListener('click', () => submitIntake('paste'));
    document.getElementById('btn-generate').addEventListener('click', () => submitIntake('generate'));
    document.getElementById('secret-value').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submitIntake('paste');
      }
    });

    render();
    if (isMcpApp) {
      rpcCall('ui/initialize', {
        appInfo: { name: 'terces', version: '1.0.0' },
        appCapabilities: {},
        protocolVersion: '2025-11-25',
      }).then((initRes) => {
        if (initRes && initRes.hostContext) applyHostContext(initRes.hostContext);
        rpcNotify('ui/notifications/initialized', {});
        reportHeight();
      }).catch(() => {});
    }
  </script>
</body>
</html>`
}

export async function handleSecretMcpTool(input: {
  readonly rpcID: string | number | null
  readonly toolName: string
  readonly args: McpArgs
  readonly actor: SecretActor
  readonly tokenScopes: string | ReadonlyArray<string>
  readonly vault: SecretVaultService
  readonly appDomain: string
  readonly targets: UpstreamTargets
}): Promise<Response> {
  if (!tokenAllowsSecretTool(input.tokenScopes, input.toolName)) {
    return json(
      200,
      AttentionMcp.jsonRpcError(
        input.rpcID,
        -32003,
        `Agent token lacks required scope (${SECRET_TOOL_SCOPES[input.toolName]}) for ${input.toolName}.`,
      ),
    )
  }

  try {
    if (input.toolName === "secret_find") {
      const queries = Array.isArray(input.args.queries)
        ? input.args.queries.filter((q): q is string => typeof q === "string")
        : []
      const result = await input.vault.find({ actor: input.actor, queries })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        }),
      )
    }

    if (input.toolName === "config_get") {
      const idOrName =
        typeof input.args.id_or_name === "string"
          ? input.args.id_or_name
          : typeof input.args.name === "string"
            ? input.args.name
            : ""
      if (!idOrName.trim()) {
        return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32602, "id_or_name is required."))
      }
      const result = await input.vault.getConfig({ actor: input.actor, idOrName })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        }),
      )
    }

    if (input.toolName === "config_set") {
      const name = typeof input.args.name === "string" ? input.args.name : ""
      const value = typeof input.args.value === "string" ? input.args.value : ""
      const scopeOpt = decodeScope(input.args.scope ?? (input.actor.tenantID ? "space" : "personal"))
      if (!name.trim() || !value || Option.isNone(scopeOpt)) {
        return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32602, "Invalid config_set arguments."))
      }
      const shareWithEmails = Array.isArray(input.args.share_with_emails)
        ? input.args.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      const result = await input.vault.setConfig({
        actor: input.actor,
        scope: scopeOpt.value,
        name,
        value,
        ...(typeof input.args.notes === "string" ? { notes: input.args.notes } : null),
        ...(shareWithEmails ? { shareWithEmails } : null),
      })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        }),
      )
    }

    if (input.toolName === "secret_generate") {
      const name = typeof input.args.name === "string" ? input.args.name : ""
      const kindOpt = decodeKind(input.args.kind)
      const algoOpt = decodeAlgorithm(input.args.algorithm)
      const scopeOpt = decodeScope(input.args.scope ?? (input.actor.tenantID ? "space" : "personal"))
      const hosts = Array.isArray(input.args.allowed_hosts)
        ? input.args.allowed_hosts.filter((h): h is string => typeof h === "string")
        : []
      const rotation = parseRotation(input.args.rotation)
      if (
        !name ||
        Option.isNone(kindOpt) ||
        Option.isNone(algoOpt) ||
        Option.isNone(scopeOpt) ||
        typeof rotation === "string"
      ) {
        return json(
          200,
          AttentionMcp.jsonRpcError(
            input.rpcID,
            -32602,
            typeof rotation === "string" ? rotation : "Invalid secret_generate arguments.",
          ),
        )
      }
      const shareWithEmails = Array.isArray(input.args.share_with_emails)
        ? input.args.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      const result = await input.vault.generate({
        actor: input.actor,
        scope: scopeOpt.value,
        name,
        kind: kindOpt.value,
        algorithm: algoOpt.value,
        allowedHosts: hosts,
        injection: parseInjection(input.args.injection),
        rotation,
        ...(typeof input.args.notes === "string" ? { notes: input.args.notes } : null),
        ...(shareWithEmails ? { shareWithEmails } : null),
      })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
        }),
      )
    }

    if (input.toolName === "secret_request_input") {
      const name = typeof input.args.name === "string" ? input.args.name : ""
      const kindOpt = decodeKind(input.args.kind)
      const scopeOpt = decodeScope(input.args.scope ?? (input.actor.tenantID ? "space" : "personal"))
      const hosts = Array.isArray(input.args.allowed_hosts)
        ? input.args.allowed_hosts.filter((h): h is string => typeof h === "string")
        : []
      const rotation = parseRotation(input.args.rotation)
      if (!name || Option.isNone(kindOpt) || Option.isNone(scopeOpt) || typeof rotation === "string") {
        return json(
          200,
          AttentionMcp.jsonRpcError(
            input.rpcID,
            -32602,
            typeof rotation === "string" ? rotation : "Invalid secret_request_input arguments.",
          ),
        )
      }
      const shareWithEmails = Array.isArray(input.args.share_with_emails)
        ? input.args.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      const spec: IntakeSpec = {
        name,
        kind: kindOpt.value,
        allowedHosts: hosts,
        injection: parseInjection(input.args.injection),
        rotation,
        ...(typeof input.args.notes === "string" ? { notes: input.args.notes } : null),
        ...(shareWithEmails ? { shareWithEmails } : null),
      }
      const intake = await input.vault.createIntake({
        actor: input.actor,
        scope: scopeOpt.value,
        spec,
      })
      const elicitationURL = `https://${input.appDomain}/secrets/intake/${intake.token}`
      const payload = {
        intakeID: intake.intakeID,
        token: intake.token,
        spec,
        elicitation: { mode: "url", url: elicitationURL, expiresAt: intake.expiresAt },
        mcpAppResource: "ui://terces/intake",
        message: `Rendered inline via MCP App (ui://terces/intake). If your client does not support MCP Apps, open ${elicitationURL} to seal "${name}" directly into the vault.`,
      }
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [
            {
              type: "text",
              text: JSON.stringify(
                { intakeID: intake.intakeID, elicitation: payload.elicitation, message: payload.message },
                null,
                2,
              ),
            },
          ],
          structuredContent: payload,
          _meta: { ui: { resourceUri: "ui://terces/intake", intakeURL: elicitationURL } },
        }),
      )
    }

    if (input.toolName === "secret_app_complete_intake") {
      const token = typeof input.args.token === "string" ? input.args.token.trim() : ""
      if (!token) {
        return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32602, "secret_app_complete_intake requires token."))
      }
      const genOpt =
        input.args.generate_algorithm !== undefined ? decodeAlgorithm(input.args.generate_algorithm) : Option.none()
      const value = typeof input.args.value === "string" ? input.args.value : undefined
      if (Option.isNone(genOpt) && !value) {
        return json(
          200,
          AttentionMcp.jsonRpcError(
            input.rpcID,
            -32602,
            "secret_app_complete_intake requires value or generate_algorithm.",
          ),
        )
      }
      const completed = await input.vault.completeIntake({
        token,
        ...(Option.isSome(genOpt) ? { generateAlgorithm: genOpt.value } : { value }),
      })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(completed, null, 2) }],
          structuredContent: completed,
        }),
      )
    }

    if (input.toolName === "secret_bind_sandbox") {
      const sandboxKey = typeof input.args.sandbox_key === "string" ? input.args.sandbox_key.trim() : ""
      const rawIDs = Array.isArray(input.args.secret_ids) ? input.args.secret_ids : []
      const secretIDs = rawIDs
        .map((raw) => decodeSecretID(raw))
        .filter(Option.isSome)
        .map((opt) => opt.value)
      if (!sandboxKey || secretIDs.length === 0) {
        return json(
          200,
          AttentionMcp.jsonRpcError(
            input.rpcID,
            -32602,
            "secret_bind_sandbox requires sandbox_key and valid secret_ids[].",
          ),
        )
      }
      if (sandboxKey.includes(":")) {
        const expectedPrefix = input.actor.tenantID ? `${input.actor.tenantID.toLowerCase()}:` : undefined
        if (!expectedPrefix || !sandboxKey.toLowerCase().startsWith(expectedPrefix)) {
          return json(
            200,
            AttentionMcp.jsonRpcError(
              input.rpcID,
              -32603,
              "Forbidden: sandbox_key does not belong to the active space.",
            ),
          )
        }
      }
      const bindings = await input.vault.resolveSandboxBindings({ actor: input.actor, secretIDs })
      const sandboxResponse = await input.targets.forwardSandbox(
        sandboxKey,
        new Request("https://sandbox.internal/__bwf_internal__/secrets/configure", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-bwf-sandbox-internal": "1",
          },
          body: JSON.stringify({ bindings }),
        }),
      )
      if (!sandboxResponse.ok) {
        return json(
          200,
          AttentionMcp.jsonRpcError(
            input.rpcID,
            -32000,
            `Sandbox rejected secret binding (${sandboxResponse.status}).`,
          ),
        )
      }
      // Never return raw secret values—only opaque placeholder env names and allowed hosts.
      const safeSummary = bindings.map((b) => ({
        secretID: b.secretID,
        envName: b.envName,
        placeholder: b.placeholder,
        allowedHosts: b.allowedHosts,
        baseUrlProxyPath: `/__bwf_internal__/secret-proxy/${b.secretID}/`,
      }))
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify({ bound: safeSummary }, null, 2) }],
          structuredContent: { bound: safeSummary },
        }),
      )
    }

    if (input.toolName === "secret_share") {
      const secretIDOpt = decodeSecretID(input.args.secret_id)
      if (Option.isNone(secretIDOpt)) {
        return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32602, "secret_share requires a valid secret_id."))
      }
      const capabilities = Array.isArray(input.args.capabilities)
        ? input.args.capabilities.filter(
            (c): c is Secret.Capability => c === "use" || c === "rotate" || c === "share" || c === "reveal",
          )
        : undefined
      const expiresAt =
        typeof input.args.expires_in_s === "number" && Number.isFinite(input.args.expires_in_s)
          ? Date.now() + Math.round(input.args.expires_in_s * 1000)
          : undefined
      const granteeTenantOpt = decodeTenantID(input.args.grantee_space_id)
      const grant = await input.vault.share({
        actor: input.actor,
        secretID: secretIDOpt.value,
        ...(typeof input.args.grantee_email === "string" ? { granteeEmail: input.args.grantee_email } : null),
        ...(Option.isSome(granteeTenantOpt) ? { granteeTenantID: granteeTenantOpt.value } : null),
        ...(typeof input.args.grantee_agent_id === "string" ? { granteeAgentID: input.args.grantee_agent_id } : null),
        ...(capabilities ? { capabilities } : null),
        ...(expiresAt !== undefined ? { expiresAt } : null),
      })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(grant, null, 2) }],
          structuredContent: grant,
          _meta: { ui: { resourceUri: "ui://terces/share" } },
        }),
      )
    }

    if (input.toolName === "secret_rotate") {
      const secretIDOpt = decodeSecretID(input.args.secret_id)
      if (Option.isNone(secretIDOpt)) {
        return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32602, "secret_rotate requires a valid secret_id."))
      }
      const algoOpt = input.args.algorithm !== undefined ? decodeAlgorithm(input.args.algorithm) : Option.none()
      const result = await input.vault.rotate({
        actor: input.actor,
        secretID: secretIDOpt.value,
        ...(Option.isSome(algoOpt) ? { algorithm: algoOpt.value } : null),
      })
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          _meta: { ui: { resourceUri: "ui://terces/rotation" } },
        }),
      )
    }

    if (input.toolName === "secret_audit") {
      const audit = await input.vault.audit({ actor: input.actor })
      const offboarding =
        typeof input.args.revoked_email === "string" && input.args.revoked_email.trim()
          ? await input.vault.offboardingQueue({ actor: input.actor, revokedEmail: input.args.revoked_email })
          : undefined
      const payload = { ...audit, ...(offboarding ? { offboarding } : null) }
      return json(
        200,
        AttentionMcp.jsonRpcSuccess(input.rpcID, {
          content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
          structuredContent: payload,
          _meta: { ui: { resourceUri: "ui://terces/rotation" } },
        }),
      )
    }

    return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32601, `Unknown secret MCP tool: ${input.toolName}`))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return json(200, AttentionMcp.jsonRpcError(input.rpcID, -32000, message))
  }
}

/** Handles public blind-intake URL Elicitation pages (`/secrets/intake/:token`) and inbound Email Routing OTP webhooks. */
export async function handlePublicSecretRoute(input: {
  readonly request: Request
  readonly url: URL
  readonly vault: SecretVaultService
  readonly inboxWebhookSecret?: string
}): Promise<Response | undefined> {
  if (input.url.pathname.startsWith("/secrets/intake/")) {
    let token: string
    try {
      token = decodeURIComponent(input.url.pathname.slice("/secrets/intake/".length)).trim()
    } catch {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Malformed intake token encoding." })
    }
    if (!token) return json(404, { _tag: "Bwf.NotFoundError", message: "Missing intake token." })
    const row = await input.vault.getIntake(token)
    if (!row) {
      return json(404, { _tag: "Bwf.NotFoundError", message: "Intake link is invalid, expired, or already used." })
    }
    if (input.request.method === "GET") {
      const html = renderSecretIntakeHtml({
        token,
        spec: row.spec,
        submitURL: `/secrets/intake/${encodeURIComponent(token)}`,
        mode: "intake",
      })
      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
          "x-frame-options": "DENY",
          "referrer-policy": "no-referrer",
          "content-security-policy":
            "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
        },
      })
    }
    if (input.request.method === "POST") {
      const fetchSite = input.request.headers.get("sec-fetch-site")?.toLowerCase()
      if (fetchSite === "cross-site") {
        return json(403, { _tag: "Bwf.ForbiddenError", message: "Cross-site intake submission is forbidden." })
      }
      const origin = input.request.headers.get("origin")
      if (origin && origin !== input.url.origin) {
        return json(403, { _tag: "Bwf.ForbiddenError", message: "Origin mismatch on intake submission." })
      }
      const body = asRecord(await input.request.json().catch(() => undefined))
      if (!body) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid JSON body." })
      const genOpt = body.generate_algorithm !== undefined ? decodeAlgorithm(body.generate_algorithm) : Option.none()
      const value = typeof body.value === "string" ? body.value : undefined
      if (Option.isNone(genOpt) && !value) {
        return json(400, { _tag: "Bwf.InvalidRequestError", message: "Provide value or generate_algorithm." })
      }
      try {
        const result = await input.vault.completeIntake({
          token,
          ...(Option.isSome(genOpt) ? { generateAlgorithm: genOpt.value } : { value }),
        })
        return json(200, result)
      } catch (error) {
        return json(400, {
          _tag: "Bwf.InvalidRequestError",
          message: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return json(405, { _tag: "Bwf.InvalidRequestError", message: "Method not allowed." })
  }

  // Inbound Cloudflare Email Routing Worker webhook for passwordless magic links / OTPs.
  if (input.url.pathname === "/api/secrets/inbox/webhook" && input.request.method === "POST") {
    const provided = input.request.headers.get("x-bwf-inbox-secret") ?? ""
    if (!input.inboxWebhookSecret || !AttentionMcp.constantTimeEqual(provided, input.inboxWebhookSecret)) {
      return json(401, { _tag: "Bwf.UnauthorizedError", message: "Invalid inbox webhook secret." })
    }
    const body = asRecord(await input.request.json().catch(() => undefined))
    if (!body || typeof body.to !== "string" || typeof body.from !== "string" || typeof body.text !== "string") {
      return json(400, { _tag: "Bwf.InvalidRequestError", message: "Expected { to, from, subject, text }." })
    }
    const extracted = SecretBrowserBroker.extractAuthFromEmail({
      to: body.to,
      from: body.from,
      subject: typeof body.subject === "string" ? body.subject : "",
      text: body.text,
    })
    recentInboxCodes.unshift(extracted)
    if (recentInboxCodes.length > 100) recentInboxCodes.length = 100
    return json(200, { ok: true, hasOTP: Boolean(extracted.otpCode), hasMagicLink: Boolean(extracted.magicLink) })
  }

  return undefined
}

function requiredToolForSecretRoute(method: string, sub: string): string | undefined {
  if (sub === "/find" && method === "POST") return "secret_find"
  if (sub === "/config/get" && method === "POST") return "config_get"
  if (sub === "/config/set" && method === "POST") return "config_set"
  if (sub === "/create" && method === "POST") return "secret_generate"
  if (sub === "/generate" && method === "POST") return "secret_generate"
  if (sub === "/audit" && method === "GET") return "secret_audit"
  if (sub === "/inbox/latest" && method === "GET") return "secret_audit"
  if (sub.startsWith("/offboarding/") && method === "GET") return "secret_audit"
  if (sub.startsWith("/grants/") && method === "DELETE") return "secret_share"
  if (sub.startsWith("/proxy/")) return "secret_bind_sandbox"
  const actionMatch = /^\/sec_[a-z0-9]+\/(share|compare|rotate)$/u.exec(sub)
  if (actionMatch && method === "POST") {
    if (actionMatch[1] === "share") return "secret_share"
    if (actionMatch[1] === "rotate") return "secret_rotate"
    return "secret_find"
  }
  return undefined
}

/** Handles authenticated human & CLI REST routes under `/api/secrets/*`. */
export async function handleAuthenticatedSecretRoute(input: {
  readonly request: Request
  readonly url: URL
  readonly actor: SecretActor
  readonly vault: SecretVaultService
  readonly appDomain: string
  readonly tokenScopes?: ReadonlyArray<string>
  /** The person's own verified addresses, the only ones whose login codes they may read. */
  readonly inboxEmails?: ReadonlyArray<string>
}): Promise<Response | undefined> {
  if (!input.url.pathname.startsWith("/api/secrets")) return undefined
  const sub = input.url.pathname.slice("/api/secrets".length)

  if (input.tokenScopes) {
    const requiredTool = requiredToolForSecretRoute(input.request.method, sub)
    if (requiredTool && !tokenAllowsSecretTool(input.tokenScopes, requiredTool)) {
      return json(403, {
        _tag: "Bwf.ForbiddenError",
        message: `Agent token lacks required scope (${SECRET_TOOL_SCOPES[requiredTool] ?? "secrets:*"}) for ${requiredTool}.`,
      })
    }
  }

  try {
    const proxyMatch = /^\/proxy\/([^/]+)\/(.*)$/u.exec(sub)
    if (proxyMatch?.[1] !== undefined && proxyMatch[2] !== undefined) {
      const nameOrId = decodeURIComponent(proxyMatch[1])
      const restPath = proxyMatch[2]
      let secretID = Option.getOrUndefined(decodeSecretID(nameOrId))
      if (!secretID) {
        const found = await input.vault.find({ actor: input.actor, queries: [nameOrId] })
        const exact = found.matches.find((m) => m.name.toLowerCase() === nameOrId.toLowerCase())
        if (!exact) {
          return json(404, {
            _tag: "Bwf.NotFoundError",
            message: `Secret "${nameOrId}" not found or not shared with your account.`,
          })
        }
        secretID = exact.id
      }
      const bindings = await input.vault.resolveSandboxBindings({ actor: input.actor, secretIDs: [secretID] })
      const binding = bindings[0]
      if (!binding) {
        return json(403, { _tag: "Bwf.ForbiddenError", message: `Not authorized to use secret "${nameOrId}".` })
      }
      const targetHost = binding.allowedHosts[0]
      if (!targetHost) {
        return json(400, { _tag: "Bwf.InvalidRequestError", message: `Secret "${nameOrId}" has no allowed_hosts.` })
      }
      return await handleBaseUrlReverseProxy(input.request, binding.secretID, `/${restPath}`, {
        bindings: [binding],
      })
    }
    if (sub === "/find" && input.request.method === "POST") {
      const body = asRecord(await input.request.json().catch(() => ({}))) ?? {}
      const queries = Array.isArray(body.queries) ? body.queries.filter((q): q is string => typeof q === "string") : []
      return json(200, await input.vault.find({ actor: input.actor, queries }))
    }

    if (sub === "/config/get" && input.request.method === "POST") {
      const body = asRecord(await input.request.json().catch(() => undefined))
      if (!body) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid JSON body." })
      const idOrName =
        typeof body.id_or_name === "string"
          ? body.id_or_name
          : typeof body.name === "string"
            ? body.name
            : typeof body.id === "string"
              ? body.id
              : ""
      return json(200, await input.vault.getConfig({ actor: input.actor, idOrName }))
    }

    if (sub === "/config/set" && input.request.method === "POST") {
      const body = asRecord(await input.request.json().catch(() => undefined))
      if (!body) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid JSON body." })
      const scopeOpt = decodeScope(body.scope ?? (input.actor.tenantID ? "space" : "personal"))
      if (typeof body.name !== "string" || typeof body.value !== "string" || Option.isNone(scopeOpt)) {
        return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid config payload." })
      }
      const shareWithEmails = Array.isArray(body.share_with_emails)
        ? body.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      return json(
        200,
        await input.vault.setConfig({
          actor: input.actor,
          scope: scopeOpt.value,
          name: body.name,
          value: body.value,
          ...(typeof body.notes === "string" ? { notes: body.notes } : null),
          ...(shareWithEmails ? { shareWithEmails } : null),
          ...(body.force === true ? { force: true } : null),
        }),
      )
    }

    if (sub === "/create" && input.request.method === "POST") {
      const body = asRecord(await input.request.json().catch(() => undefined))
      if (!body) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid JSON body." })
      const kindOpt = decodeKind(body.kind)
      const scopeOpt = decodeScope(body.scope ?? (input.actor.tenantID ? "space" : "personal"))
      const rotation = parseRotation(body.rotation)
      const hosts = Array.isArray(body.allowed_hosts)
        ? body.allowed_hosts.filter((h): h is string => typeof h === "string")
        : []
      if (
        typeof body.name !== "string" ||
        typeof body.value !== "string" ||
        Option.isNone(kindOpt) ||
        Option.isNone(scopeOpt) ||
        typeof rotation === "string"
      ) {
        return json(400, {
          _tag: "Bwf.InvalidRequestError",
          message: typeof rotation === "string" ? rotation : "Invalid secret payload.",
        })
      }
      const shareWithEmails = Array.isArray(body.share_with_emails)
        ? body.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      return json(
        201,
        await input.vault.create({
          actor: input.actor,
          scope: scopeOpt.value,
          name: body.name,
          kind: kindOpt.value,
          value: body.value,
          allowedHosts: hosts,
          injection: parseInjection(body.injection),
          rotation,
          ...(typeof body.notes === "string" ? { notes: body.notes } : null),
          ...(shareWithEmails ? { shareWithEmails } : null),
        }),
      )
    }

    if (sub === "/generate" && input.request.method === "POST") {
      const body = asRecord(await input.request.json().catch(() => undefined))
      if (!body) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid JSON body." })
      const kindOpt = decodeKind(body.kind)
      const algoOpt = decodeAlgorithm(body.algorithm ?? "csprng-256-base64url")
      const scopeOpt = decodeScope(body.scope ?? (input.actor.tenantID ? "space" : "personal"))
      const rotation = parseRotation(body.rotation)
      const hosts = Array.isArray(body.allowed_hosts)
        ? body.allowed_hosts.filter((h): h is string => typeof h === "string")
        : []
      if (
        typeof body.name !== "string" ||
        Option.isNone(kindOpt) ||
        Option.isNone(algoOpt) ||
        Option.isNone(scopeOpt) ||
        typeof rotation === "string"
      ) {
        return json(400, {
          _tag: "Bwf.InvalidRequestError",
          message: typeof rotation === "string" ? rotation : "Invalid generate payload.",
        })
      }
      const shareWithEmails = Array.isArray(body.share_with_emails)
        ? body.share_with_emails.filter((e): e is string => typeof e === "string")
        : undefined
      return json(
        201,
        await input.vault.generate({
          actor: input.actor,
          scope: scopeOpt.value,
          name: body.name,
          kind: kindOpt.value,
          algorithm: algoOpt.value,
          allowedHosts: hosts,
          injection: parseInjection(body.injection),
          rotation,
          ...(typeof body.notes === "string" ? { notes: body.notes } : null),
          ...(shareWithEmails ? { shareWithEmails } : null),
        }),
      )
    }

    if (sub === "/audit" && input.request.method === "GET") {
      return json(200, await input.vault.audit({ actor: input.actor }))
    }

    if (sub === "/inbox/latest" && input.request.method === "GET") {
      const to = input.url.searchParams.get("to")?.trim().toLowerCase()
      const own = new Set(input.inboxEmails?.map((email) => email.toLowerCase()))
      const matches = recentInboxCodes.filter((c) => own.has(c.toAddress) && (!to || c.toAddress === to))
      return json(200, { items: matches.slice(0, 10) })
    }

    if (sub.startsWith("/offboarding/") && input.request.method === "GET") {
      const revokedEmail = decodeURIComponent(sub.slice("/offboarding/".length))
      return json(200, { items: await input.vault.offboardingQueue({ actor: input.actor, revokedEmail }) })
    }

    if (sub.startsWith("/grants/") && input.request.method === "DELETE") {
      const grantIDOpt = decodeGrantID(decodeURIComponent(sub.slice("/grants/".length)))
      if (Option.isNone(grantIDOpt)) return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid grant ID." })
      return json(200, await input.vault.revokeGrant({ actor: input.actor, grantID: grantIDOpt.value }))
    }

    const actionMatch = /^\/(sec_[a-z0-9]+)\/(share|compare|rotate)$/u.exec(sub)
    if (actionMatch && input.request.method === "POST") {
      const secretIDOpt = decodeSecretID(actionMatch[1])
      if (Option.isNone(secretIDOpt))
        return json(400, { _tag: "Bwf.InvalidRequestError", message: "Invalid secret ID." })
      const body = asRecord(await input.request.json().catch(() => ({}))) ?? {}
      if (actionMatch[2] === "share") {
        const capabilities = Array.isArray(body.capabilities)
          ? body.capabilities.filter(
              (c): c is Secret.Capability => c === "use" || c === "rotate" || c === "share" || c === "reveal",
            )
          : undefined
        const granteeTenantOpt = decodeTenantID(body.grantee_space_id)
        return json(
          201,
          await input.vault.share({
            actor: input.actor,
            secretID: secretIDOpt.value,
            ...(typeof body.grantee_email === "string" ? { granteeEmail: body.grantee_email } : null),
            ...(Option.isSome(granteeTenantOpt) ? { granteeTenantID: granteeTenantOpt.value } : null),
            ...(typeof body.grantee_agent_id === "string" ? { granteeAgentID: body.grantee_agent_id } : null),
            ...(capabilities ? { capabilities } : null),
          }),
        )
      }
      if (actionMatch[2] === "compare") {
        if (typeof body.value !== "string")
          return json(400, { _tag: "Bwf.InvalidRequestError", message: "value is required." })
        return json(
          200,
          await input.vault.compare({ actor: input.actor, secretID: secretIDOpt.value, candidateValue: body.value }),
        )
      }
      if (actionMatch[2] === "rotate") {
        const algoOpt = body.algorithm !== undefined ? decodeAlgorithm(body.algorithm) : Option.none()
        return json(
          200,
          await input.vault.rotate({
            actor: input.actor,
            secretID: secretIDOpt.value,
            ...(typeof body.new_value === "string" ? { newValue: body.new_value } : null),
            ...(Option.isSome(algoOpt) ? { algorithm: algoOpt.value } : null),
          }),
        )
      }
    }

    return undefined
  } catch (error) {
    return json(400, {
      _tag: "Bwf.InvalidRequestError",
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

export { SecretVault }
