import { Telemetry } from "../packages/schema/src/telemetry.js"

function toPascal(name: string): string {
  return name
    .split(/[._-]+/)
    .filter((part) => part.length > 0)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("")
}

const entries = Object.entries(Telemetry.REGISTRY)

const variants = entries.map(([name]) => `    ${toPascal(name)}`).join("\n")
const wireMatches = entries.map(([name]) => `        TelemetryEventKind.${toPascal(name)} => "${name}"`).join("\n")
const domainMatches = entries
  .map(([name, spec]) => `        TelemetryEventKind.${toPascal(name)} => "${spec.domain}"`)
  .join("\n")

const output = `/// Generated from packages/schema/src/telemetry.ts by script/generate-telemetry-blood.ts.
/// Do not edit by hand; update the schema registry and re-run \`bun run telemetry:codegen\`.
namespace desktop

pub const TELEMETRY_SCHEMA_VERSION: u32 = 1
pub const TELEMETRY_MAX_BATCH_EVENTS: u64 = ${Telemetry.MAX_BATCH_EVENTS}
pub const TELEMETRY_TRACEPARENT_HEADER: str = "${Telemetry.TRACEPARENT_HEADER}"
pub const TELEMETRY_BAGGAGE_HEADER: str = "${Telemetry.BAGGAGE_HEADER}"
pub const TELEMETRY_SERVER_TIME_HEADER: str = "${Telemetry.SERVER_TIME_HEADER}"

@derive(Copy, Eq)
pub enum TelemetryEventKind {
${variants}
}

pub fn TelemetryEventKind.wire_name(k: TelemetryEventKind) -> str {
    match k {
${wireMatches}
    }
}

pub fn TelemetryEventKind.domain(k: TelemetryEventKind) -> str {
    match k {
${domainMatches}
    }
}
`

const target = "packages/desktop/src/telemetry_schema.blood"
await Bun.write(target, output)
console.log(`Wrote ${entries.length} telemetry event kinds to ${target}`)
