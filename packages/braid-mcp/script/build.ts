import path from "node:path"

const root = path.resolve(import.meta.dir, "..")
const build = await Bun.build({
  entrypoints: [path.join(root, "src/ui.ts")],
  target: "browser",
  minify: true,
})

if (!build.success) {
  for (const log of build.logs) console.error(log)
  process.exit(1)
}

const output = build.outputs[0]
if (!output) {
  console.error("Build produced no output")
  process.exit(1)
}

const js = await output.text()
const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<style>
  /* The app gives its own colors and fonts. Without them, these are the inks of packages/seven/base/look.blood. */
  :root {
    color-scheme: light dark;
    --ink: var(--color-text-primary, light-dark(oklch(0.21 0.004 258), oklch(0.96 0.002 258)));
    --second: var(--color-text-secondary, color-mix(in srgb, var(--ink) 66%, transparent));
    --green: var(--color-text-success, light-dark(oklch(0.542 0.088 154.34), oklch(0.66 0.116 154.62)));
    --red: var(--color-text-danger, light-dark(oklch(0.559 0.147 23.74), oklch(0.635 0.157 23.73)));
    --mono: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  }
  * { box-sizing: border-box; }
  body { margin: 0; color: var(--ink); font: 13px/20px var(--font-sans, system-ui, -apple-system, sans-serif); }
  #app { padding: 4px 0; }
  b { font-weight: 600; white-space: nowrap; }
  .row { display: flex; align-items: center; gap: 8px; min-width: 0; }
  .row.top { align-items: flex-start; }
  .row.top > .mark { margin-top: 2px; }
  .small { font-size: 12px; line-height: 18px; }
  .under { padding-left: 24px; }
  .quiet { color: var(--second); }
  .mono { font-family: var(--mono); }
  .cut { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .row > .cut { flex: 1; }
  .still { white-space: nowrap; }
  .mark { flex: none; width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  .mark.ok { color: var(--green); }
  .mark.err { color: var(--red); }
  .mark.busy { color: var(--second); animation: turn 0.9s linear infinite; }
  @keyframes turn { to { transform: rotate(360deg); } }
  @media (prefers-reduced-motion: reduce) { .mark.busy { animation: none; } }
  .link { appearance: none; border: 0; padding: 0; background: none; font: inherit; color: var(--second); cursor: pointer; text-align: left; border-radius: 3px; white-space: nowrap; }
  .link.mono { font-family: var(--mono); }
  .link.plain { color: var(--ink); }
  .link:hover { color: var(--ink); text-decoration: underline; text-underline-offset: 2px; }
  .link:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
  .list { list-style: none; margin: 0; padding: 0; }
  .list .row { padding: 1px 0; }
  .log { margin: 6px 0 0 24px; padding: 6px 8px; max-height: 148px; overflow: auto; border-radius: 6px; font: 11px/16px var(--mono); white-space: pre-wrap; overflow-wrap: anywhere; color: var(--second); background: color-mix(in srgb, var(--ink) 5%, transparent); }
</style>
</head>
<body>
  <div id="app"></div>
  <script type="module">${js}</script>
</body>
</html>`

const outPath = path.join(root, "dist/land-card.html")
await Bun.write(outPath, html)
console.log(`Built ${outPath} (${html.length} bytes)`)

const serverBuild = await Bun.build({
  entrypoints: [path.join(root, "src/server.ts")],
  outdir: path.join(root, "dist"),
  target: "bun",
})

if (!serverBuild.success) {
  for (const log of serverBuild.logs) console.error(log)
  process.exit(1)
}
console.log(`Built ${path.join(root, "dist/server.js")}`)
