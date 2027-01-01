import { existsSync } from "node:fs"
import { copyFile, lstat, mkdir, readdir } from "node:fs/promises"
import path from "node:path"

// Zero external npm imports, as in the daemon.

/** The empty tree, which every repository knows. */
const NOTHING = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
const IDENTITY = ["-c", "user.name=Build with Friends", "-c", "user.email=build@bwf.chat"]
/** Turns kept with their files. Older ones can't be undone any more. */
const MOST_TURNS = 200
/** What a project without a repository, and so without a list of its own, is not followed in. */
const NOT_FOLLOWED = [
  ".bwf",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".vite",
  ".venv",
  "__pycache__",
  ".cache",
  "*.log",
]

export interface ChangedFile {
  readonly file: string
  readonly additions: number
  readonly deletions: number
  readonly status: "added" | "deleted" | "modified"
}

/** What the agent changed in one answer. */
export interface Turn {
  /** The agent's message that made the first change. */
  readonly id: string
  readonly before: string
  readonly after: string
  readonly files: ReadonlyArray<ChangedFile>
  readonly undoneBy?: string
  /** Its files are on the default branch. */
  readonly landed?: boolean
}

interface Repository {
  readonly root: string
  readonly gitDirectory: string
  /** The file that remembers the turns. */
  readonly kept: string
  /** It is the project's, not our own. */
  readonly real: boolean
}

interface Kept {
  readonly open?: { readonly id: string; readonly before: string }
  readonly turns: ReadonlyArray<Turn>
}

export class WorkRefused extends Error {
  readonly _tag = "WorkRefused" as const
  constructor(
    readonly reason: "no-repository" | "unknown" | "conflict" | "nothing" | "rejected",
    message: string,
  ) {
    super(message)
  }
}

export function isWorkRefused(error: unknown): error is WorkRefused {
  return typeof error === "object" && error !== null && "_tag" in error && error._tag === "WorkRefused"
}

export type Work = ReturnType<typeof channelWork>

/**
 * Follows what the agent changes in a channel's repository, answer by answer. Each state is a commit of its own under
 * `refs/bwf`, made through a separate index, so the person's branch, index and files stay as they are.
 */
export function channelWork(root: string, env: Record<string, string | undefined>) {
  // Two of these at once would race for the index.
  let queue: Promise<unknown> = Promise.resolve()
  const inTurn = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run)
    queue = next.catch(() => {})
    return next
  }

  const run = async (repo: Repository, args: ReadonlyArray<string>, input?: string, index?: string) => {
    const child = Bun.spawn(["git", ...args], {
      cwd: repo.root,
      env: {
        ...env,
        GIT_TERMINAL_PROMPT: "0",
        GIT_OPTIONAL_LOCKS: "0",
        GIT_DIR: repo.gitDirectory,
        GIT_WORK_TREE: repo.root,
        ...(index ? { GIT_INDEX_FILE: index } : null),
      },
      stdin: input === undefined ? "ignore" : new TextEncoder().encode(input),
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])
    return { stdout, stderr, code }
  }
  const git = async (repo: Repository, args: ReadonlyArray<string>, input?: string, index?: string) => {
    const result = await run(repo, args, input, index)
    if (result.code !== 0) throw new Error(`git ${args[0]} failed (${result.code}): ${result.stderr.trim()}`)
    return result.stdout
  }
  const line = async (repo: Repository, args: ReadonlyArray<string>) => {
    const result = await run(repo, args)
    return result.code === 0 ? result.stdout.trim() : undefined
  }

  /** The repository the agent works in. While there is none, one of our own beside its files follows them. */
  const repository = async (directory: string): Promise<Repository | undefined> => {
    if (!existsSync(directory)) return undefined
    const found = await findRepository(directory)
    if (found) {
      // In a linked worktree `.git` is a file that names the directory.
      const link = path.join(found, ".git")
      const place = (await lstat(link)).isFile() ? (await Bun.file(link).text()).replace("gitdir:", "").trim() : link
      return repositoryAt(found, path.resolve(found, place), true)
    }
    const own = ownRepository(directory)
    if (!existsSync(own.gitDirectory)) {
      await mkdir(own.gitDirectory, { recursive: true })
      await git(own, ["init", "--quiet"])
      await Bun.write(path.join(own.gitDirectory, "info/exclude"), NOT_FOLLOWED.join("\n"))
    }
    return own
  }
  const ownRepository = (directory: string) =>
    repositoryAt(directory, path.join(root, ".bwf/work", path.relative(root, directory) || "root"), false)
  const required = async (directory: string) => {
    const found = await repository(directory)
    if (!found) throw new WorkRefused("no-repository", "The channel has no files yet.")
    return found
  }

  /** The files as they are now, as a tree. */
  const capture = async (repo: Repository) => {
    const index = path.join(repo.gitDirectory, "bwf-index")
    if (!existsSync(index) && existsSync(path.join(repo.gitDirectory, "index"))) {
      await copyFile(path.join(repo.gitDirectory, "index"), index)
    }
    await git(repo, ["add", "--all", "--", "."], undefined, index)
    return (await git(repo, ["write-tree"], undefined, index)).trim()
  }
  /** Keeps a tree from being cleaned up. */
  const keep = async (repo: Repository, tree: string, name: string) => {
    const commit = (await git(repo, [...IDENTITY, "commit-tree", tree, "-m", name])).trim()
    await git(repo, ["update-ref", `refs/bwf/${name}`, commit])
    return commit
  }

  const files = async (repo: Repository, from: string, to: string): Promise<ReadonlyArray<ChangedFile>> => {
    const range = ["diff-tree", "-r", "--no-renames", "-z"]
    const [counts, kinds] = await Promise.all([
      git(repo, [...range, "--numstat", from, to]),
      git(repo, [...range, "--name-status", from, to]),
    ])
    const status = new Map<string, ChangedFile["status"]>()
    const parts = kinds.split("\0")
    for (let at = 0; at + 1 < parts.length; at += 2) {
      status.set(parts[at + 1], parts[at] === "A" ? "added" : parts[at] === "D" ? "deleted" : "modified")
    }
    return counts.split("\0").flatMap((entry) => {
      const [additions, deletions, ...rest] = entry.split("\t")
      const file = rest.join("\t")
      if (!file) return []
      // Git counts no lines in a binary file and writes "-".
      return [
        {
          file,
          additions: Number(additions) || 0,
          deletions: Number(deletions) || 0,
          status: status.get(file) ?? "modified",
        },
      ]
    })
  }
  const patches = async (repo: Repository, from: string, to: string, changed: ReadonlyArray<ChangedFile>) =>
    Promise.all(
      changed.map(async (file) => ({
        ...file,
        patch: await git(repo, ["diff", "--no-renames", "--no-color", "--no-ext-diff", from, to, "--", file.file]),
      })),
    )

  /** Carries the difference between two states over to the files as they are now. */
  const carry = async (repo: Repository, from: string, to: string) => {
    const now = await keep(repo, await capture(repo), "now")
    const merged = await run(repo, [
      ...IDENTITY,
      "merge-tree",
      "--write-tree",
      "--name-only",
      `--merge-base=${from}`,
      now,
      to,
    ])
    if (merged.code === 1) {
      const names = merged.stdout.split("\n\n")[0].split("\n").slice(1)
      throw new WorkRefused("conflict", names.join("\n"))
    }
    if (merged.code !== 0) throw new Error(`git merge-tree failed (${merged.code}): ${merged.stderr.trim()}`)
    const patch = await git(repo, ["diff", "--binary", "--full-index", "--no-renames", now, merged.stdout.trim()])
    if (patch.length > 0) await git(repo, ["apply", "--whitespace=nowarn"], patch)
  }

  /** Its name where it came from, such as "acme/shop". */
  const named = async (repo: Repository) =>
    /([^/:]+\/[^/]+?)(?:\.git)?\/?$/u.exec((await line(repo, ["remote", "get-url", "origin"])) ?? "")?.[1]
  /** The default branch as it was last fetched. */
  const upstream = async (repo: Repository) => {
    const named = await line(repo, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"])
    if (named) return named
    for (const name of ["origin/main", "origin/master"]) {
      if (await line(repo, ["rev-parse", "--verify", "--quiet", name])) return name
    }
    return undefined
  }
  /** Where the channel's work left the default branch. */
  const start = async (repo: Repository, base: string | undefined) =>
    (base && (await line(repo, ["merge-base", "HEAD", base]))) ??
    (await line(repo, ["rev-parse", "--verify", "--quiet", "HEAD"])) ??
    NOTHING

  /** The turns that aren't on the default branch, and what else isn't. */
  const waiting = async (repo: Repository, kept: Kept) => {
    const base = await upstream(repo)
    const from = await start(repo, base)
    const now = await capture(repo)
    const left = await files(repo, from, now)
    const names = new Set(left.map((file) => file.file))
    const turns = kept.turns.filter(
      (turn) => !turn.undoneBy && !turn.landed && turn.files.some((file) => names.has(file.file)),
    )
    const known = new Set(turns.flatMap((turn) => turn.files.map((file) => file.file)))
    return { base, from, now, turns, other: left.filter((file) => !known.has(file.file)) }
  }

  const finish = async (repo: Repository, kept: Kept): Promise<Kept> => {
    if (!kept.open) return kept
    const after = await capture(repo)
    const changed = await files(repo, kept.open.before, after)
    if (changed.length === 0) return { turns: kept.turns }
    const turn: Turn = {
      id: kept.open.id,
      before: kept.open.before,
      after: await keep(repo, after, `${kept.open.id}/after`),
      files: changed,
    }
    const turns = [...kept.turns.filter((other) => other.id !== turn.id), turn]
    await Promise.all(
      turns
        .slice(0, -MOST_TURNS)
        .flatMap((old) =>
          ["before", "after"].map((end) => run(repo, ["update-ref", "-d", `refs/bwf/${old.id}/${end}`])),
        ),
    )
    return { turns: turns.slice(-MOST_TURNS) }
  }

  /** The agent made the repository during its answer, so everything in it is new. A clone is nothing the agent wrote. */
  const begunWithout = async (repo: Repository, directory: string): Promise<Kept["open"]> => {
    if (!repo.real || (await line(repo, ["remote", "get-url", "origin"]))) return undefined
    const own = ownRepository(directory)
    const before = await readKept(own)
    if (before.open) await writeKept(own, { turns: before.turns })
    return before.open && { id: before.open.id, before: NOTHING }
  }

  return {
    /** The agent is about to touch the files in this message. */
    begin: (directory: string, id: string) =>
      inTurn(async () => {
        const repo = await repository(directory)
        if (!repo) return
        const kept = await readKept(repo)
        if (kept.open?.id === id) return
        const closed = await finish(repo, kept)
        const before = await keep(repo, await capture(repo), `${id}/before`)
        await writeKept(repo, { ...closed, open: { id, before } })
      }),
    /** It has stopped. */
    end: (directory: string) =>
      inTurn(async () => {
        const repo = await repository(directory)
        if (!repo) return
        const kept = await readKept(repo)
        await writeKept(
          repo,
          await finish(repo, kept.open ? kept : { ...kept, open: await begunWithout(repo, directory) }),
        )
      }),
    state: (directory: string) =>
      inTurn(async () => {
        const repo = await repository(directory)
        if (!repo) return { turns: [], waiting: [], other: [], instructions: false }
        const kept = await readKept(repo)
        const left = await waiting(repo, kept)
        return {
          repository: await named(repo),
          branch: repo.real ? await line(repo, ["symbolic-ref", "--short", "HEAD"]) : undefined,
          base: left.base?.slice("origin/".length),
          instructions: existsSync(path.join(repo.root, "AGENTS.md")),
          root: repo.root,
          turns: kept.turns.map(({ id, files: changed, undoneBy }) => ({ id, files: changed, undoneBy })),
          waiting: left.turns.map((turn) => turn.id),
          other: left.other,
        }
      }),
    /** Where the channel's files are, which is inside the directory when the repository was cloned beside others. */
    root: async (directory: string) => (await findRepository(directory)) ?? directory,
    /** Writes what the agent reads first in every answer. */
    instruct: (directory: string, text: string) =>
      inTurn(async () => {
        const repo = await required(directory)
        await Bun.write(path.join(repo.root, "AGENTS.md"), text)
      }),
    /** The patches of one turn, or with "other" of what isn't on the default branch and came from no turn. */
    patches: (directory: string, id: string) =>
      inTurn(async () => {
        const repo = await required(directory)
        const kept = await readKept(repo)
        if (id === "other") {
          const left = await waiting(repo, kept)
          return patches(repo, left.from, left.now, left.other)
        }
        const turn = kept.turns.find((item) => item.id === id)
        if (!turn) throw new WorkRefused("unknown", "That change is not known any more.")
        return patches(repo, turn.before, turn.after, turn.files)
      }),
    /** Takes one turn back, or puts it back, and leaves what came after it as it is. */
    undo: (directory: string, id: string, by: string | undefined) =>
      inTurn(async () => {
        const repo = await required(directory)
        const kept = await readKept(repo)
        const turn = kept.turns.find((item) => item.id === id)
        if (!turn) throw new WorkRefused("unknown", "That change is not known any more.")
        if (Boolean(turn.undoneBy) === Boolean(by)) return
        await (by ? carry(repo, turn.after, turn.before) : carry(repo, turn.before, turn.after))
        await writeKept(repo, {
          ...kept,
          // Undoing something that is on the default branch is a new change, which still has to go there.
          turns: kept.turns.map((item) => (item.id === id ? { ...item, undoneBy: by, landed: false } : item)),
        })
      }),
    /** Brings everything in the channel to the default branch. */
    push: (directory: string, input: { readonly message: string; readonly name: string; readonly email: string }) =>
      inTurn(async () => {
        const repo = await required(directory)
        const kept = await readKept(repo)
        const base = await upstream(repo)
        if (!base) throw new WorkRefused("no-repository", "The repository has nowhere to push to.")
        const branch = base.slice("origin/".length)
        const person = ["-c", `user.name=${input.name}`, "-c", `user.email=${input.email}`]
        await git(repo, ["add", "--all"])
        if ((await run(repo, ["diff", "--cached", "--quiet"])).code !== 0) {
          await git(repo, [...person, "commit", "--no-verify", "-F", "-"], input.message)
        }
        await git(repo, ["fetch", "origin", branch])
        const merged = await run(repo, [...person, "merge", "--no-edit", base])
        if (merged.code !== 0) {
          const names = (await line(repo, ["diff", "--name-only", "--diff-filter=U"])) ?? ""
          await run(repo, ["merge", "--abort"])
          throw new WorkRefused("conflict", names)
        }
        if ((await line(repo, ["rev-parse", "HEAD"])) === (await line(repo, ["rev-parse", base]))) {
          throw new WorkRefused("nothing", "Everything is there already.")
        }
        const pushed = await run(repo, ["push", "origin", `HEAD:refs/heads/${branch}`])
        if (pushed.code !== 0) throw new WorkRefused("rejected", pushed.stderr.trim())
        await writeKept(repo, { ...kept, turns: kept.turns.map((turn) => ({ ...turn, landed: true })) })
      }),
  }
}

function isChangedFile(value: unknown): value is ChangedFile {
  if (typeof value !== "object" || value === null) return false
  if (!("file" in value) || typeof value.file !== "string") return false
  if (!("additions" in value) || typeof value.additions !== "number") return false
  if (!("deletions" in value) || typeof value.deletions !== "number") return false
  return "status" in value && (value.status === "added" || value.status === "deleted" || value.status === "modified")
}

function isTurn(value: unknown): value is Turn {
  if (typeof value !== "object" || value === null) return false
  if (!("id" in value) || typeof value.id !== "string") return false
  if (!("before" in value) || typeof value.before !== "string") return false
  if (!("after" in value) || typeof value.after !== "string") return false
  if (!("files" in value) || !Array.isArray(value.files) || !value.files.every(isChangedFile)) return false
  if ("undoneBy" in value && value.undoneBy !== undefined && typeof value.undoneBy !== "string") return false
  if ("landed" in value && value.landed !== undefined && typeof value.landed !== "boolean") return false
  return true
}

function parseKept(value: unknown): Kept {
  if (typeof value !== "object" || value === null) return { turns: [] }
  const turns = "turns" in value && Array.isArray(value.turns) ? value.turns.filter(isTurn) : []
  const openRaw = "open" in value ? value.open : undefined
  const open =
    typeof openRaw === "object" &&
    openRaw !== null &&
    "id" in openRaw &&
    typeof openRaw.id === "string" &&
    "before" in openRaw &&
    typeof openRaw.before === "string"
      ? { id: openRaw.id, before: openRaw.before }
      : undefined
  return open ? { open, turns } : { turns }
}

async function readKept(repo: Repository): Promise<Kept> {
  const raw: unknown = await Bun.file(repo.kept)
    .json()
    .catch(() => undefined)
  return parseKept(raw)
}

function writeKept(repo: Repository, kept: Kept) {
  return Bun.write(repo.kept, JSON.stringify(kept))
}

function repositoryAt(root: string, gitDirectory: string, real: boolean): Repository {
  return { root, gitDirectory, real, kept: path.join(gitDirectory, "bwf-turns.json") }
}

/** The repository in the channel's directory, or the one cloned beside files that were there before. */
async function findRepository(directory: string): Promise<string | undefined> {
  if (existsSync(path.join(directory, ".git"))) return directory
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const below = entries.find((entry) => entry.isDirectory() && existsSync(path.join(directory, entry.name, ".git")))
  return below && path.join(directory, below.name)
}
