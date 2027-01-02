export * as GitHubSource from "./source.js"

import { Change } from "@bwf/schema/change"
import type { GitHub } from "@bwf/schema/github"
import { Source } from "@bwf/schema/source"
import { Schema } from "effect"
import { Braid } from "../changes/braid.js"
import { briefOf, withoutEntry } from "../changes/entry.js"
import { GitHubRequests } from "./requests.js"

/**
 * Reads the code of a repository from GitHub, and who wrote it. Nothing here knows about tenants, so whoever calls this
 * has to check that a tenant chose the repository.
 */
export interface Interface {
  /** All of these are undefined when the repository has no such thing. */
  readonly tree: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    at?: Source.Sha,
  ) => Promise<Source.Tree | undefined>
  readonly text: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    at: Source.Sha,
    path: Source.Path,
  ) => Promise<Source.Text | undefined>
  readonly origins: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    at: Source.Sha,
    path: Source.Path,
  ) => Promise<Source.Origins | undefined>
  /** Newest first. Of one file or folder, when there is a path. */
  readonly landings: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    path?: Source.Path,
  ) => Promise<ReadonlyArray<Source.Landing> | undefined>
  /** What is in a folder, or at the top, and what changed each of it last. */
  readonly parts: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    at: Source.Sha,
    path?: Source.Path,
  ) => Promise<ReadonlyArray<Source.Part> | undefined>
  readonly search: (
    installation: GitHub.InstallationID,
    repo: GitHub.RepositoryName,
    words: string,
  ) => Promise<ReadonlyArray<Source.Match>>
}

const MAX_TEXT = 400_000
const MAX_REASON = 4_000
const MAX_MATCHES = 30
/** Each one is a look through the history. */
const MAX_PARTS = 60

export const make = (source: GitHubRequests.Source): Interface => {
  const { request, query } = GitHubRequests.make(source)

  return {
    tree: async (installation, repo, at) => {
      const head =
        at ?? (await request(installation, `/repos/${repo}/commits/HEAD`, Schema.Struct({ sha: Source.Sha })))?.sha
      if (!head) return undefined
      const found = await request(installation, `/repos/${repo}/git/trees/${head}?recursive=1`, TreeAnswer)
      return (
        found &&
        new Source.Tree({
          sha: head,
          files: found.tree.flatMap((item) =>
            item.type === "blob" ? [new Source.File({ path: item.path, size: item.size ?? 0 })] : [],
          ),
          cut: found.truncated,
        })
      )
    },

    text: async (installation, repo, at, path) => {
      const found = await query(installation, TEXT_QUERY, { ...named(repo), what: `${at}:${path}` }, TextAnswer)
      const blob = found.repository?.object
      if (blob?.byteSize === undefined) return undefined
      const kind = blob.isBinary
        ? "binary"
        : blob.isTruncated || blob.byteSize > MAX_TEXT || blob.text === null
          ? "large"
          : "text"
      return new Source.Text({ path, kind, size: blob.byteSize, text: kind === "text" ? (blob.text ?? "") : "" })
    },

    origins: async (installation, repo, at, path) => {
      const found = await query(installation, ORIGINS_QUERY, { ...named(repo), at, path }, OriginsAnswer)
      const ranges = found.repository?.object?.blame?.ranges
      if (!ranges) return undefined
      const places = new Map<string, number>()
      const landings: Array<Source.Landing> = []
      const spans = ranges.map((range) => {
        const place = places.get(range.commit.oid) ?? landings.length
        if (place === landings.length) {
          places.set(range.commit.oid, place)
          landings.push(landingOf(repo, range.commit))
        }
        return new Source.Span({ from: range.startingLine, to: range.endingLine, landing: place })
      })
      return new Source.Origins({ landings, spans })
    },

    landings: async (installation, repo, path) => {
      const found = await query(
        installation,
        path === undefined ? LANDINGS_QUERY : PATH_LANDINGS_QUERY,
        { ...named(repo), ...(path === undefined ? null : { path }) },
        LandingsAnswer,
      )
      if (!found.repository) return undefined
      return (found.repository.defaultBranchRef?.target.history.nodes ?? []).map((commit) => landingOf(repo, commit))
    },

    parts: async (installation, repo, at, path) => {
      const what = `${at}:${path ?? ""}`
      const folder = await query(installation, FOLDER_QUERY, { ...named(repo), what }, FolderAnswer)
      const names = folder.repository?.object?.entries?.slice(0, MAX_PARTS).map((entry) => entry.name)
      if (!names) return undefined
      const paths = Object.fromEntries(names.map((name, i) => [`p${i}`, path === undefined ? name : `${path}/${name}`]))
      const found = await query(installation, partsQuery(names.length), { ...named(repo), at, ...paths }, PartsAnswer)
      return names.flatMap((name, i) => {
        const commit = found.repository?.object?.[`p${i}`]?.nodes[0]
        return commit ? [new Source.Part({ name, landing: landingOf(repo, commit) })] : []
      })
    },

    search: async (installation, repo, words) => {
      // In quotes, so that nobody can name another repository of the installation in the words.
      const asked = `"${words.replaceAll(/["\\]/gu, " ").trim()}" repo:${repo}`
      const found = await request(
        installation,
        `/search/code?per_page=${MAX_MATCHES}&q=${encodeURIComponent(asked)}`,
        SearchAnswer,
        { accept: "application/vnd.github.text-match+json" },
      )
      return (found?.items ?? [])
        .filter((item) => item.repository.full_name.toLowerCase() === repo.toLowerCase())
        .map(
          (item) =>
            new Source.Match({
              path: item.path,
              fragments: (item.text_matches ?? []).flatMap((match) =>
                match.property === "content" ? [match.fragment] : [],
              ),
            }),
        )
    },
  }
}

// ---------------------------------------------------------------------------------------------

const named = (repo: GitHub.RepositoryName) => ({ owner: repo.split("/")[0], name: repo.split("/")[1] })

const TreeAnswer = Schema.Struct({
  truncated: Schema.Boolean,
  tree: Schema.Array(
    Schema.Struct({ path: Schema.String, type: Schema.String, size: Schema.optionalKey(Schema.Number) }),
  ),
})

const TEXT_QUERY = `query($owner: String!, $name: String!, $what: String!) {
  repository(owner: $owner, name: $name) {
    object(expression: $what) { ... on Blob { byteSize isBinary isTruncated text } }
  }
}`
const TextAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        // Without fields when it is a folder.
        Schema.Struct({
          byteSize: Schema.optionalKey(Schema.Number),
          isBinary: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
          isTruncated: Schema.optionalKey(Schema.Boolean),
          text: Schema.optionalKey(Schema.NullOr(Schema.String)),
        }),
      ),
    }),
  ),
})

const COMMIT = `oid message committedDate author { name user { login } }
  associatedPullRequests(first: 5) { nodes { number state } }`
const Commit = Schema.Struct({
  oid: Source.Sha,
  message: Schema.String,
  committedDate: Schema.String,
  author: Schema.NullOr(
    Schema.Struct({
      name: Schema.NullOr(Schema.String),
      user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
    }),
  ),
  associatedPullRequests: Schema.NullOr(
    Schema.Struct({ nodes: Schema.Array(Schema.Struct({ number: Schema.Number, state: Schema.String })) }),
  ),
})

const ORIGINS_QUERY = `query($owner: String!, $name: String!, $at: GitObjectID!, $path: String!) {
  repository(owner: $owner, name: $name) {
    object(oid: $at) {
      ... on Commit { blame(path: $path) { ranges { startingLine endingLine commit { ${COMMIT} } } } }
    }
  }
}`
const OriginsAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.Struct({
          blame: Schema.optionalKey(
            Schema.NullOr(
              Schema.Struct({
                ranges: Schema.Array(
                  Schema.Struct({ startingLine: Schema.Number, endingLine: Schema.Number, commit: Commit }),
                ),
              }),
            ),
          ),
        }),
      ),
    }),
  ),
})

const landingsQuery = (variable: string, filter: string) => `query($owner: String!, $name: String!${variable}) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { target { ... on Commit { history(first: 50${filter}) { nodes { ${COMMIT} } } } } }
  }
}`
const LANDINGS_QUERY = landingsQuery("", "")
const PATH_LANDINGS_QUERY = landingsQuery(", $path: String!", ", path: $path")
const LandingsAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      // A repository without a commit has no branch.
      defaultBranchRef: Schema.NullOr(
        Schema.Struct({ target: Schema.Struct({ history: Schema.Struct({ nodes: Schema.Array(Commit) }) }) }),
      ),
    }),
  ),
})

const FOLDER_QUERY = `query($owner: String!, $name: String!, $what: String!) {
  repository(owner: $owner, name: $name) { object(expression: $what) { ... on Tree { entries { name } } } }
}`
const FolderAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.Struct({ entries: Schema.optionalKey(Schema.Array(Schema.Struct({ name: Schema.String }))) }),
      ),
    }),
  ),
})

const partsQuery = (count: number) => {
  const all = Array.from({ length: count }, (_, i) => i)
  return `query($owner: String!, $name: String!, $at: GitObjectID!${all.map((i) => `, $p${i}: String!`).join("")}) {
  repository(owner: $owner, name: $name) {
    object(oid: $at) {
      ... on Commit { oid ${all.map((i) => `p${i}: history(first: 1, path: $p${i}) { nodes { ${COMMIT} } }`).join(" ")} }
    }
  }
}`
}
const PartsAnswer = Schema.Struct({
  repository: Schema.NullOr(
    Schema.Struct({
      object: Schema.NullOr(
        Schema.StructWithRest(Schema.Struct({ oid: Source.Sha }), [
          Schema.Record(Schema.TemplateLiteral(["p", Schema.Number]), Schema.Struct({ nodes: Schema.Array(Commit) })),
        ]),
      ),
    }),
  ),
})

const SearchAnswer = Schema.Struct({
  items: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      repository: Schema.Struct({ full_name: Schema.String }),
      text_matches: Schema.optionalKey(
        Schema.Array(Schema.Struct({ property: Schema.String, fragment: Schema.String })),
      ),
    }),
  ),
})

function landingOf(repo: GitHub.RepositoryName, commit: typeof Commit.Type) {
  const [subject = "", ...rest] = commit.message.split("\n")
  const brief = briefOf(commit.message)
  const pull = commit.associatedPullRequests?.nodes.find((item) => item.state === "MERGED")
  return new Source.Landing({
    sha: commit.oid,
    change: Change.ID.make(`github:${repo.replace("/", ":")}:${pull?.number ?? commit.oid}`),
    title: brief.title || subject,
    asked: brief.words ? { words: brief.words, who: brief.who } : undefined,
    reason: Braid.wordsOf({ body: withoutEntry(rest.join("\n")), transcript: "" }).description.slice(0, MAX_REASON),
    author: commit.author?.user?.login ?? commit.author?.name ?? "",
    landedAt: Date.parse(commit.committedDate),
  })
}
