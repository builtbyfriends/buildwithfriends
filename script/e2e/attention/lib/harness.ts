import { mkdir, mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { startLoopbackProviders } from "../providers/index.ts"
import type { LoopbackProviders } from "../providers/index.ts"
import { startIntegratedStack } from "./bootstrap.ts"
import { DaemonClient, GatewayClient } from "./clients.ts"
import type { FeatureID, HttpResponse, MilestoneID, RunConfig, TierNumber } from "./types.ts"

export class AssertionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "AssertionError"
  }
}

export function assert(condition: unknown, message = "Assertion failed"): asserts condition {
  if (!condition) {
    throw new AssertionError(message)
  }
}

export function assertEqual<T>(actual: T, expected: T, message?: string): void {
  if (actual !== expected) {
    const detail = `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`
    throw new AssertionError(message ? `${message}: ${detail}` : detail)
  }
}

export function assertNotEqual<T>(actual: T, unexpected: T, message?: string): void {
  if (actual === unexpected) {
    const detail = `Expected value not to equal ${JSON.stringify(unexpected)}`
    throw new AssertionError(message ? `${message}: ${detail}` : detail)
  }
}

export function assertDeepEqual(actual: unknown, expected: unknown, message?: string): void {
  if (!Bun.deepEquals(actual, expected)) {
    const detail = `Expected ${JSON.stringify(expected)}, received ${JSON.stringify(actual)}`
    throw new AssertionError(message ? `${message}: ${detail}` : detail)
  }
}

export function assertIncludes(haystack: string | readonly unknown[], needle: unknown, message?: string): void {
  const found =
    typeof haystack === "string" ? typeof needle === "string" && haystack.includes(needle) : haystack.includes(needle)
  if (!found) {
    const detail = `Expected ${JSON.stringify(haystack)} to include ${JSON.stringify(needle)}`
    throw new AssertionError(message ? `${message}: ${detail}` : detail)
  }
}

export function assertStatus(res: HttpResponse<unknown>, expectedStatus: number, message?: string): void {
  if (res.status !== expectedStatus) {
    const snippet = res.text.slice(0, 300)
    const detail = `Expected HTTP ${expectedStatus}, received ${res.status} (body: ${snippet})`
    throw new AssertionError(message ? `${message}: ${detail}` : detail)
  }
}

export async function assertRejects<T>(
  fn: () => Promise<T>,
  expectedMessage?: string,
  message?: string,
): Promise<Error> {
  try {
    await fn()
  } catch (error_) {
    const error = error_ instanceof Error ? error_ : new Error(String(error_))
    if (expectedMessage && !error.message.includes(expectedMessage)) {
      const detail = `Expected error message to include ${JSON.stringify(expectedMessage)}, received ${JSON.stringify(error.message)}`
      throw new AssertionError(message ? `${message}: ${detail}` : detail)
    }
    return error
  }
  throw new AssertionError(message ?? "Expected async operation to reject, but it resolved")
}

export async function pollUntil<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs = 10_000,
  intervalMs = 100,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  let lastError: unknown = null

  while (Date.now() < deadline) {
    try {
      const value = await fn()
      if (value !== null && value !== undefined && value !== false) {
        return value
      }
    } catch (error) {
      lastError = error
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    await Bun.sleep(Math.min(intervalMs, remaining))
  }

  const suffix = lastError instanceof Error ? `: ${lastError.message}` : ""
  throw new AssertionError(`pollUntil timed out after ${timeoutMs}ms${suffix}`)
}

export type TestContext = {
  config: RunConfig
  tempDir: string
  artifactsDir: string
  providers: LoopbackProviders
  alice: GatewayClient
  bob: GatewayClient
  viewer: GatewayClient
  agent: GatewayClient
  daemon: DaemonClient
  addCleanup: (fn: () => Promise<void> | void) => void
  log: (line: string) => void
}

export type TestCase = {
  id: string
  tier: TierNumber
  milestone: MilestoneID
  features: readonly FeatureID[]
  title: string
  requiresLiveStack?: boolean
  run: (ctx: TestContext) => Promise<void>
}

export function loadRunConfig(overrides: Partial<RunConfig> = {}): RunConfig {
  const gatewayUrl = overrides.gatewayUrl ?? process.env.BWF_GATEWAY_URL ?? "http://127.0.0.1:8787"
  return {
    gatewayUrl,
    daemonUrl: overrides.daemonUrl ?? process.env.BWF_DAEMON_URL ?? "http://127.0.0.1:4210",
    authUrl: overrides.authUrl ?? process.env.BWF_AUTH_URL ?? gatewayUrl,
    memoryGateSock:
      overrides.memoryGateSock ?? process.env.BWF_MEMORY_GATE_SOCK ?? path.join(os.tmpdir(), "bwf-memory-gate.sock"),
    desktopBin: overrides.desktopBin ?? process.env.BWF_DESKTOP_BIN ?? "",
    tokenAlice: overrides.tokenAlice ?? process.env.BWF_E2E_TOKEN_ALICE ?? "",
    tokenBob: overrides.tokenBob ?? process.env.BWF_E2E_TOKEN_BOB ?? "",
    tokenViewer: overrides.tokenViewer ?? process.env.BWF_E2E_TOKEN_VIEWER ?? "",
    agentToken: overrides.agentToken ?? process.env.BWF_E2E_AGENT_TOKEN ?? "",
    userIdAlice: overrides.userIdAlice ?? process.env.BWF_E2E_USER_ALICE ?? "usr_alice",
    userIdBob: overrides.userIdBob ?? process.env.BWF_E2E_USER_BOB ?? "usr_bob",
    spaceA: overrides.spaceA ?? process.env.BWF_E2E_SPACE_A ?? "space-a",
    spaceB: overrides.spaceB ?? process.env.BWF_E2E_SPACE_B ?? "space-b",
    projectA: overrides.projectA ?? process.env.BWF_E2E_PROJECT_A ?? "project-a",
    artifactsDir: overrides.artifactsDir ?? process.env.BWF_E2E_ARTIFACTS_DIR ?? "",
  }
}

export async function createRunContext(
  overrides: Partial<RunConfig> = {},
  options: { quiet?: boolean } = {},
): Promise<{ ctx: TestContext; runTestCleanups: () => Promise<void>; teardown: () => Promise<void> }> {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), "bwf-attention-e2e-"))
  const providers = startLoopbackProviders()
  const stackCleanups: Array<() => Promise<void> | void> = []
  const testCleanups: Array<() => Promise<void> | void> = []

  let resolvedOverrides = overrides
  if (!overrides.gatewayUrl && !process.env.BWF_GATEWAY_URL) {
    const stack = await startIntegratedStack(providers, tempDir)
    stackCleanups.push(() => stack.stop())
    resolvedOverrides = { ...stack.config, ...overrides }
  }

  const config = loadRunConfig(resolvedOverrides)
  const artifactsDir = config.artifactsDir || path.join(tempDir, "artifacts")
  await mkdir(artifactsDir, { recursive: true })
  let tornDown = false

  const runTestCleanups = async () => {
    const pending = testCleanups.splice(0).reverse()
    for (const fn of pending) {
      try {
        await fn()
      } catch {
        // Continue running remaining per-test cleanup hooks
      }
    }
  }

  const teardown = async () => {
    if (tornDown) return
    tornDown = true
    process.off("SIGINT", onSignal)
    process.off("SIGTERM", onSignal)

    await runTestCleanups()
    for (const fn of stackCleanups.reverse()) {
      try {
        await fn()
      } catch {
        // Continue running remaining teardown hooks
      }
    }
    providers.stopAll()
    await rm(tempDir, { recursive: true, force: true })
  }

  const onSignal = () => {
    void teardown().finally(() => process.exit(130))
  }
  process.on("SIGINT", onSignal)
  process.on("SIGTERM", onSignal)

  const ctx: TestContext = {
    config: { ...config, artifactsDir },
    tempDir,
    artifactsDir,
    providers,
    alice: new GatewayClient(config.gatewayUrl, config.tokenAlice || null),
    bob: new GatewayClient(config.gatewayUrl, config.tokenBob || null),
    viewer: new GatewayClient(config.gatewayUrl, config.tokenViewer || null),
    agent: new GatewayClient(config.gatewayUrl, config.agentToken || null),
    daemon: new DaemonClient(config.daemonUrl),
    addCleanup: (fn) => {
      testCleanups.push(fn)
    },
    log: (line) => {
      if (!options.quiet) {
        process.stdout.write(`${line}\n`)
      }
    },
  }

  return { ctx, runTestCleanups, teardown }
}
