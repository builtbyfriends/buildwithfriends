import { AgentSandbox } from "@bwf/core/sandbox/provider"
import type { Tenant } from "@bwf/schema/tenant"
import type { EnvironmentDriver } from "@opencode/sdk/environment/effect"
import { EnvironmentFiles, WorkspaceProvider } from "@opencode/sdk/environment/effect"
import type { OpenCodeWorkerd } from "@opencode/sdk/workerd/effect"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Effect, PlatformError, Predicate, Redacted, Sink, Stream } from "effect"
import { ChildProcessSpawner } from "effect/process"
import type { ChildProcess } from "effect/process"
import type { DurableObjectBinding } from "./adapters.js"
import { SandboxProcess } from "./sandbox-process.js"

/** Name the provider is registered under; workspaces created for apps use it. */
export const PROVIDER = "bwf"
/** Home directory inside the app container; the agent works in `AgentSandbox.directory` below it. */
export const WORKSPACE_HOME = AgentSandbox.ROOT

const SHELL = "/bin/bash"

class SandboxRequestFailed extends Error {
  readonly _tag = "SandboxRequestFailed" as const
  constructor(
    readonly action: string,
    readonly status: number,
  ) {
    super(`AppSandbox request ${action} failed with status ${status}.`)
  }
}

function isSandboxRequestFailed(value: unknown): value is SandboxRequestFailed {
  return Predicate.hasProperty(value, "_tag") && value._tag === "SandboxRequestFailed"
}

/** One app's sandbox Durable Object, addressed by its deterministic sandbox ID. */
function sandbox(namespace: DurableObjectBinding, sandboxID: string) {
  const stub = namespace.get(namespace.idFromName(sandboxID.toLowerCase()))
  const send = (action: string, body: unknown) =>
    stub.fetch(
      new Request(`https://sandbox.internal/__bwf_internal__/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-bwf-sandbox-internal": "1" },
        body: JSON.stringify(body),
      }),
    )
  return {
    /** Opens the connection that runs one command in the container. */
    exec: async (): Promise<WebSocket> => {
      const response = await stub.fetch(
        new Request("https://sandbox.internal/__bwf_internal__/exec/attach", {
          headers: { upgrade: "websocket", "x-bwf-sandbox-internal": "1" },
        }),
      )
      if (!response.webSocket) throw new SandboxRequestFailed("exec/attach", response.status)
      return response.webSocket
    },
    post: async <T = unknown>(action: string, body: unknown = {}): Promise<T> => {
      const response = await send(action, body)
      if (!response.ok) throw new SandboxRequestFailed(action, response.status)
      return (await response.json()) as T
    },
  }
}

type Sandbox = ReturnType<typeof sandbox>

function unwrap(value: string | Redacted.Redacted<string>): string {
  return Redacted.isRedacted(value) ? Redacted.value(value) : value
}

function unwrapEnv(
  env: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined,
): Readonly<Record<string, string>> | undefined {
  if (!env) return undefined
  return Object.fromEntries(
    Object.entries(env).flatMap(([key, value]) => (value === undefined ? [] : [[key, unwrap(value)] as const])),
  )
}

function decodeBase64(input: string): Uint8Array {
  return Uint8Array.from(atob(input), (char) => char.charCodeAt(0))
}

function encodeBase64(bytes: Uint8Array): string {
  return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""))
}

/** Signals a command and waits for it to end, with SIGKILL once `forceKillAfter` has passed. */
function stop(process: SandboxProcess, options: ChildProcess.KillOptions) {
  return Effect.suspend(() => {
    if (!process.running) return Effect.void
    process.kill(options.killSignal ?? "SIGTERM")
    const ended = Effect.promise(() => process.exited.then(() => {}).catch(() => {}))
    if (options.forceKillAfter === undefined) return ended
    return Effect.timeoutOrElse(ended, {
      duration: options.forceKillAfter,
      orElse: () => Effect.sync(() => process.kill("SIGKILL")),
    })
  })
}

/** Runs OpenCode's process and file operations inside the app container instead of the Durable Object. */
function makeDriver(target: Sandbox): EnvironmentDriver.Driver {
  const files = <T>(action: string, path: string, body: unknown = { path }) =>
    Effect.tryPromise({
      try: () => target.post<T>(action, body),
      catch: (cause) => new EnvironmentFiles.Failed({ path, cause }),
    })

  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand") {
        return yield* PlatformError.systemError({
          _tag: "Unknown",
          module: "BwfSandbox",
          method: "spawn",
          description: "Piped commands are not supported directly; wrap in a shell invocation.",
        })
      }
      const failed = (method: string) => (cause: unknown) =>
        PlatformError.systemError({
          _tag: "Unknown",
          module: "BwfSandbox",
          method,
          pathOrDescriptor: command.command,
          cause,
        })
      const stdin = command.options.stdin
      const input = Stream.isStream(stdin)
        ? stdin
        : typeof stdin === "object" && Stream.isStream(stdin.stream)
          ? stdin.stream
          : undefined

      const process = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new SandboxProcess(target.exec(), {
              argv: [command.command, ...command.args.map(unwrap)],
              cwd: command.options.cwd,
              env: unwrapEnv(command.options.env),
              stdin: input !== undefined,
            }),
        ),
        // Whoever started the command is gone, as when the agent is stopped.
        (process) =>
          stop(process, {
            killSignal: command.options.killSignal,
            forceKillAfter: command.options.forceKillAfter ?? CrossSpawnSpawner.RELEASE_FORCE_KILL_AFTER,
          }),
      )
      const pid = yield* Effect.tryPromise({ try: () => process.started, catch: failed("spawn") })
      if (input) {
        yield* input.pipe(
          Stream.runForEach((chunk) => Effect.sync(() => process.write(chunk))),
          Effect.ensuring(Effect.sync(() => process.endInput())),
          Effect.ignore,
          Effect.forkScoped,
        )
      }
      const output = (stream: ReadableStream<Uint8Array>) =>
        Stream.fromReadableStream({ evaluate: () => stream, onError: failed("read") })
      const stdout = output(process.stdout)
      const stderr = output(process.stderr)
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(pid),
        exitCode: Effect.tryPromise({ try: () => process.exited, catch: failed("exitCode") }).pipe(
          Effect.flatMap((exit) =>
            exit.code === null
              ? Effect.fail(failed("exitCode")(new CrossSpawnSpawner.KilledBySignal(exit.signal ?? "SIGTERM")))
              : Effect.succeed(ChildProcessSpawner.ExitCode(exit.code)),
          ),
        ),
        exitStatus: Effect.tryPromise({ try: () => process.exited, catch: failed("exitStatus") }).pipe(
          Effect.map((exit): ChildProcessSpawner.ExitStatus =>
            exit.code === null
              ? { _tag: "Signaled", signal: exit.signal ?? "SIGTERM" }
              : { _tag: "Exited", code: ChildProcessSpawner.ExitCode(exit.code) },
          ),
        ),
        isRunning: Effect.sync(() => process.running),
        kill: (options) =>
          stop(process, {
            killSignal: options?.killSignal ?? command.options.killSignal,
            forceKillAfter: options?.forceKillAfter ?? command.options.forceKillAfter,
          }),
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      })
    }),
  )

  const stat = (path: string, follow: boolean) =>
    files<{ readonly info: AgentSandbox.FileInfo | null }>("fs/stat", path, { path, follow }).pipe(
      Effect.flatMap((data) =>
        data.info ? Effect.succeed(data.info) : Effect.fail(new EnvironmentFiles.NotFound({ path })),
      ),
    )

  const overrides: Partial<EnvironmentFiles.Files> = {
    read: (path, range) =>
      files<AgentSandbox.FileContent>("fs/read", path, { path, range }).pipe(
        // The daemon answers 404 for anything that isn't a regular file. OpenCode's read tool lists a directory only
        // when `read` fails with `WrongKind`, so a missing path is told apart from another kind here.
        Effect.catch((error) =>
          isSandboxRequestFailed(error.cause) && error.cause.status === 404
            ? Effect.flatMap(stat(path, true), (info) =>
                Effect.fail(new EnvironmentFiles.WrongKind({ path, actual: info.type })),
              )
            : Effect.fail(error),
        ),
        Effect.map((data) => ({
          info: { type: "file" as const, size: data.size, mtimeMs: data.mtimeMs },
          bytes: decodeBase64(data.contentBase64),
        })),
      ),
    stat: (path) => stat(path, false),
    write: (path, bytes) => files("fs/write", path, { path, contentBase64: encodeBase64(bytes) }).pipe(Effect.asVoid),
    list: (path) =>
      files<{ readonly entries: ReadonlyArray<AgentSandbox.FileEntry> }>("fs/list", path).pipe(
        Effect.map((data) => data.entries.map((entry) => ({ name: entry.name, type: entry.type }))),
      ),
    remove: (path) => files("fs/remove", path).pipe(Effect.asVoid),
    mkdir: (path) => files("fs/mkdir", path).pipe(Effect.asVoid),
  }

  return { spawner, overrides, options: { home: Effect.succeed(WORKSPACE_HOME), shell: SHELL } }
}

type Provider = NonNullable<OpenCodeWorkerd.CreateOptions["workspaceProviders"]>[string]

function callSandbox(target: Sandbox, action: string, body: unknown, message: string) {
  return Effect.tryPromise({
    try: () => target.post(action, body),
    catch: (cause) => new WorkspaceProvider.Error({ message, cause }),
  })
}

/**
 * OpenCode workspace provider backed by one `AppSandboxDO` (and its Cloudflare Container) per workspace.
 *
 * The sandbox is keyed by `AgentSandbox.sandboxID(tenantID, workspaceID)`, the same key the Edge Gateway
 * uses to route an app's preview, so the agent edits the container the preview serves.
 */
export function makeWorkspaceProvider(
  tenantID: Tenant.ID,
  namespace: DurableObjectBinding,
  options?: { readonly getDefaultArtifactsRepo?: () => string | undefined },
) {
  const resolve = (workspaceID: string, binding: WorkspaceProvider.Binding | null) =>
    sandbox(
      namespace,
      binding && typeof binding.sandboxID === "string"
        ? binding.sandboxID
        : AgentSandbox.sandboxID(tenantID, workspaceID),
    )
  const ensureBody = (workspaceID: string) => {
    const artifactsRepo = options?.getDefaultArtifactsRepo?.()
    return {
      directory: AgentSandbox.directory(workspaceID),
      ...(artifactsRepo ? { artifactsRepo } : null),
    }
  }

  return {
    options: { home: Effect.succeed(WORKSPACE_HOME), shell: SHELL },
    create: ({ workspaceID }) => {
      const sandboxID = AgentSandbox.sandboxID(tenantID, workspaceID)
      return callSandbox(
        sandbox(namespace, sandboxID),
        "ensure",
        ensureBody(workspaceID),
        "Failed to create app sandbox.",
      ).pipe(Effect.as({ binding: { sandboxID } }))
    },
    connect: ({ workspaceID, binding }) => {
      const target = resolve(workspaceID, binding)
      return callSandbox(target, "ensure", ensureBody(workspaceID), "Failed to connect to app sandbox.").pipe(
        Effect.map(() => makeDriver(target)),
      )
    },
    suspendForIdle: ({ workspaceID, binding }) =>
      callSandbox(resolve(workspaceID, binding), "suspend", {}, "Failed to suspend idle app sandbox.").pipe(
        Effect.asVoid,
      ),
    destroy: ({ workspaceID, binding }) =>
      callSandbox(resolve(workspaceID, binding), "destroy", {}, "Failed to destroy app sandbox.").pipe(Effect.asVoid),
  } satisfies Provider
}
