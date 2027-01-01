import { describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { join, resolve, sep } from "node:path"

const directory = resolve(import.meta.dir, "..")
const core = resolve(import.meta.dir, "../../core")
const db = resolve(import.meta.dir, "../../db")
const services = resolve(import.meta.dir, "../../../services")

describe("client import boundaries", () => {
  test("never bundles packages/core, packages/db, services, or server DB drivers", async () => {
    const inputs = await bundleInputs("@bwf/client")

    expect(within(inputs, core)).toEqual([])
    expect(within(inputs, db)).toEqual([])
    expect(within(inputs, services)).toEqual([])
    expect(inputs.filter((file) => /\/(?:pg|drizzle-orm|@openauthjs)\//u.test(file))).toEqual([])
  })
})

async function bundleInputs(specifier: string) {
  const temporary = await mkdtemp(join(import.meta.dir, ".import-boundary-"))
  const entrypoint = join(temporary, "index.ts")
  const metafile = join(temporary, "meta.json")
  try {
    await Bun.write(entrypoint, `export * from ${JSON.stringify(specifier)}`)
    const child = Bun.spawn(
      [
        process.execPath,
        "build",
        entrypoint,
        "--target=browser",
        "--format=esm",
        "--packages=bundle",
        `--metafile=${metafile}`,
        `--outdir=${join(temporary, "out")}`,
      ],
      { cwd: directory, stdout: "pipe", stderr: "pipe" },
    )
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    if (exitCode !== 0) throw new Error(stdout + stderr)
    const metadata: { inputs: Record<string, { bytes: number }> } = await Bun.file(metafile).json()
    return Object.keys(metadata.inputs).map((file) => resolve(directory, file))
  } finally {
    await rm(temporary, { recursive: true, force: true })
  }
}

function within(inputs: ReadonlyArray<string>, dir: string) {
  const prefix = dir.endsWith(sep) ? dir : dir + sep
  return inputs.filter((input) => input === dir || input.startsWith(prefix))
}
