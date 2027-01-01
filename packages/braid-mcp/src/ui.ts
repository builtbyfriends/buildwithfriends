import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps"
import { isSafeLinkUrl, statusWords } from "./answer.js"
import type { Landing, Status } from "./answer.js"

const rootEl = document.getElementById("app")
if (!rootEl) throw new Error("Missing #app container")
const root: HTMLElement = rootEl
const app = new App({ name: "BWF Braid", version: "0.1.0" }, {})
const SVG = "http://www.w3.org/2000/svg"

/** Everything goes in as text, so nothing from a commit or a log can become markup. */
function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  name: string,
  ...children: (Node | string | undefined | false)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = name
  node.append(...children.filter((child): child is Node | string => Boolean(child)))
  return node
}

function mark(kind: "ok" | "err" | "busy"): Element {
  const svg = document.createElementNS(SVG, "svg")
  svg.setAttribute("class", `mark ${kind}`)
  svg.setAttribute("viewBox", "0 0 16 16")
  svg.setAttribute("aria-hidden", "true")
  const path = document.createElementNS(SVG, "path")
  const shapes = { ok: "M3.5 8.5l3 3 6-7", err: "M4.5 4.5l7 7M11.5 4.5l-7 7", busy: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5" }
  path.setAttribute("d", shapes[kind])
  svg.append(path)
  return svg
}

function link(text: string, url: string | undefined, name = "link", title = ""): HTMLElement {
  if (!url || !isSafeLinkUrl(url)) return el("span", name.replace("link", "").trim(), text)
  const button = el("button", name, text)
  button.type = "button"
  if (title) button.title = title
  button.addEventListener("click", () => void app.openLink({ url }))
  return button
}

function proofLinks(proofs: Landing["proofs"]): HTMLElement[] {
  return proofs.map((proof, i) =>
    link(proofs.length === 1 ? "Proof" : `Proof ${i + 1}`, proof.url, "link", proof.label),
  )
}

function showBusy(intent: unknown) {
  const words = typeof intent === "string" && intent ? intent : ""
  root.replaceChildren(
    el("div", "row", mark("busy"), el("b", "", words ? "Landing" : "Reading main"), el("span", "cut quiet", words)),
  )
}

function showLanding(landing: Landing) {
  if (landing.ok) {
    const passed = landing.checks.length
    root.replaceChildren(
      el(
        "div",
        "row",
        mark("ok"),
        el("b", "", landing.status === "landed" ? "Landed" : "Ready to land"),
        el("span", "cut", landing.subject ?? ""),
      ),
      el(
        "div",
        "row small quiet under",
        landing.sha && link(landing.sha.slice(0, 9), landing.url, "link mono"),
        passed > 0 && el("span", "", passed === 1 ? "1 check passed" : `${passed} checks passed`),
        ...proofLinks(landing.proofs),
      ),
    )
    return
  }
  const log = landing.log ? el("pre", "log", landing.log) : undefined
  root.replaceChildren(
    el("div", "row top", mark("err"), el("b", "", "Not landed"), el("span", "", landing.error ?? "It didn't say why")),
    ...(landing.subject ? [el("div", "small quiet under cut", landing.subject)] : []),
    ...(log ? [log] : []),
  )
  // What went wrong is at the end.
  if (log) log.scrollTop = log.scrollHeight
}

function showStatus(status: Status) {
  const refresh = el("button", "link small", "Refresh")
  refresh.type = "button"
  refresh.addEventListener("click", () => {
    refresh.disabled = true
    void app
      .callServerTool({ name: "bwf_land_status", arguments: { cwd: status.repo } })
      .then((res) => show(res.structuredContent))
      .finally(() => {
        refresh.disabled = false
      })
  })
  root.replaceChildren(
    el(
      "div",
      "row",
      el("b", "", statusWords(status)),
      el("span", "cut quiet small mono", status.branch),
      Boolean(app.getHostCapabilities()?.serverTools) && refresh,
    ),
    el("div", "small quiet", "Newest on main"),
    el(
      "ul",
      "list small",
      ...status.landed.map((commit) =>
        el(
          "li",
          "row",
          link(commit.subject, commit.url, "link plain cut"),
          ...proofLinks(commit.proofs.slice(0, 1)),
          el("span", "quiet still", commit.when),
        ),
      ),
    ),
  )
}

type ProofItem = Landing["proofs"][number]
type CheckItem = Landing["checks"][number]
type LandedItem = Status["landed"][number]

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null
}

function isOptionalString(value: unknown): value is string | undefined {
  return value === undefined || typeof value === "string"
}

function isProof(value: unknown): value is ProofItem {
  return (
    isObject(value) &&
    "label" in value &&
    typeof value.label === "string" &&
    "url" in value &&
    typeof value.url === "string"
  )
}

function isCheck(value: unknown): value is CheckItem {
  return (
    isObject(value) &&
    "name" in value &&
    typeof value.name === "string" &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    "ms" in value &&
    typeof value.ms === "number"
  )
}

function isLanded(value: unknown): value is LandedItem {
  return (
    isObject(value) &&
    "sha" in value &&
    typeof value.sha === "string" &&
    "subject" in value &&
    typeof value.subject === "string" &&
    "when" in value &&
    typeof value.when === "string" &&
    (!("url" in value) || isOptionalString(value.url)) &&
    "proofs" in value &&
    Array.isArray(value.proofs) &&
    value.proofs.every(isProof)
  )
}

function isStatus(value: unknown): value is Status {
  return (
    isObject(value) &&
    "repo" in value &&
    typeof value.repo === "string" &&
    "branch" in value &&
    typeof value.branch === "string" &&
    "toLand" in value &&
    typeof value.toLand === "number" &&
    "behind" in value &&
    typeof value.behind === "number" &&
    "dirty" in value &&
    typeof value.dirty === "number" &&
    "landed" in value &&
    Array.isArray(value.landed) &&
    value.landed.every(isLanded)
  )
}

function isLanding(value: unknown): value is Landing {
  return (
    isObject(value) &&
    "ok" in value &&
    typeof value.ok === "boolean" &&
    "status" in value &&
    (value.status === "landed" || value.status === "ready" || value.status === "not_landed") &&
    (!("reason" in value) || isOptionalString(value.reason)) &&
    (!("error" in value) || isOptionalString(value.error)) &&
    (!("next" in value) || isOptionalString(value.next)) &&
    (!("sha" in value) || isOptionalString(value.sha)) &&
    (!("subject" in value) || isOptionalString(value.subject)) &&
    (!("url" in value) || isOptionalString(value.url)) &&
    "checks" in value &&
    Array.isArray(value.checks) &&
    value.checks.every(isCheck) &&
    "proofs" in value &&
    Array.isArray(value.proofs) &&
    value.proofs.every(isProof) &&
    (!("log" in value) || isOptionalString(value.log))
  )
}

function show(answer: unknown) {
  if (isStatus(answer)) showStatus(answer)
  else if (isLanding(answer)) showLanding(answer)
}

function applyTheme(ctx: ReturnType<typeof app.getHostContext>) {
  if (ctx?.theme) applyDocumentTheme(ctx.theme)
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
}

app.ontoolinput = (input) => showBusy(input.arguments?.intent)
app.ontoolresult = (result) => show(result.structuredContent)
app.onhostcontextchanged = (ctx) => applyTheme(ctx)

void app.connect().then(() => applyTheme(app.getHostContext()))
