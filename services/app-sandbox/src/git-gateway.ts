import { Artifacts } from "@bwf/core/changes/artifacts"
import { GitHubApp } from "@bwf/core/github/app"
import { GitHub } from "@bwf/schema/github"

/**
 * Outbound HTTPS git proxy registered via `interceptOutboundHttps` on `github.com`, `api.github.com`,
 * and Cloudflare Artifacts remotes (`*.artifacts.cloudflare.net`).
 *
 * - For GitHub: signs git smart-HTTP and `/repos/<owner>/<repo>` REST calls with short-lived GitHub App
 *   installation tokens for the repositories that the tenant chose.
 * - For Cloudflare Artifacts: mints short-lived repo-scoped tokens via `env.ARTIFACTS` strictly for
 *   the sandbox's authorized repos/forks (enforcing read vs write scope so a read-only baseline cannot
 *   be pushed to). Containers never hold live GitHub or Artifacts credentials.
 */

export interface ArtifactsRepoGrant {
  readonly name: string
  readonly scope: "read" | "write"
}

export interface GitGatewayEnv {
  readonly GITHUB_APP_ID?: string
  readonly GITHUB_APP_PRIVATE_KEY?: string
  readonly ARTIFACTS?: Artifacts.ArtifactsNamespace
}

/** What the sandbox's tenant chose on GitHub; the only repositories that this gateway signs for. */
export interface GitGatewayProps extends GitHub.Access {
  /** Cloudflare Artifacts repositories/forks this sandbox may access, with their max scope. */
  readonly artifactsRepos?: ReadonlyArray<ArtifactsRepoGrant>
}

/** The repository a git smart-HTTP request is for (`/<owner>/<repo>[.git]/info/refs` and so on). */
const GIT_PATH = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/(?:info\/refs|git-upload-pack|git-receive-pack)$/u
/** A Cloudflare Artifacts git smart-HTTP path (`/<prefix...>/<repo>[.git]/...` or `/<repo>[.git]/...`). */
const ARTIFACTS_GIT_PATH = /^\/(?:[^/]+\/)*([^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/u
/** The repository a GitHub REST API request is for (`/repos/<owner>/<repo>[/...]`). */
const API_REPO_PATH = /^\/repos\/([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)(?:\/.*)?$/u
const INSTALLATION_TTL_MS = 5 * 60 * 1000
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000
const ARTIFACTS_TOKEN_TTL_SECONDS = 600
const ARTIFACTS_TOKEN_REFRESH_MARGIN_MS = 60 * 1000

/** Repository -> installation answers, and installation tokens, cached per isolate. */
const repositories = new Map<
  string,
  { readonly installation: GitHub.InstallationID | undefined; readonly at: number }
>()
const tokens = new Map<GitHub.InstallationID, { readonly token: string; readonly expiresAt: number }>()
const artifactsTokens = new Map<string, { readonly password: string; readonly expiresAt: number }>()

export interface GitTarget {
  readonly kind: "github" | "artifacts"
  readonly repository: string
  readonly auth: "basic" | "bearer"
  readonly write: boolean
}

export function isArtifactsHost(hostname: string): boolean {
  return (
    hostname === "artifacts.cloudflare.net" ||
    hostname.endsWith(".artifacts.cloudflare.net") ||
    hostname === "artifacts.cloudflare.com" ||
    hostname.endsWith(".artifacts.cloudflare.com")
  )
}

export function gitTarget(url: URL): GitTarget | undefined {
  if (url.protocol !== "https:") return undefined
  if (url.hostname === "github.com") {
    const match = GIT_PATH.exec(url.pathname)
    if (!match) return undefined
    const write = url.pathname.endsWith("/git-receive-pack") || url.searchParams.get("service") === "git-receive-pack"
    return { kind: "github", repository: `${match[1]}/${match[2]}`.toLowerCase(), auth: "basic", write }
  }
  if (url.hostname === "api.github.com") {
    const match = API_REPO_PATH.exec(url.pathname)
    if (!match) return undefined
    const owner = match[1]
    const repo = match[2]
    if (owner === "." || owner === ".." || repo === "." || repo === "..") return undefined
    return { kind: "github", repository: `${owner}/${repo}`.toLowerCase(), auth: "bearer", write: false }
  }
  if (isArtifactsHost(url.hostname)) {
    const match = ARTIFACTS_GIT_PATH.exec(url.pathname)
    if (!match) return undefined
    const repo = match[1]
    const op = match[2]
    if (repo === "." || repo === "..") return undefined
    const write = op === "git-receive-pack" || url.searchParams.get("service") === "git-receive-pack"
    return { kind: "artifacts", repository: repo, auth: "basic", write }
  }
  return undefined
}

export function gitRepository(url: URL) {
  return gitTarget(url)?.repository
}

export async function signGitRequest(request: Request, env: GitGatewayEnv, props: GitGatewayProps) {
  // The intercept matches the TLS server name, but the URL comes from the Host header the container sets.
  const target = gitTarget(new URL(request.url))
  if (!target) return request

  if (target.kind === "artifacts") {
    if (!env.ARTIFACTS) return request
    const grants = props.artifactsRepos ?? []
    const grant = grants.find((item) => item.name === target.repository)
    if (!grant) return request
    if (target.write && grant.scope !== "write") return request
    const scope = target.write ? "write" : grant.scope
    const password = await artifactsPasswordFor(env.ARTIFACTS, target.repository, scope)
    const headers = new Headers(request.headers)
    headers.set("authorization", `Basic ${btoa(`x-access-token:${password}`)}`)
    return new Request(request, { headers })
  }

  if (
    !env.GITHUB_APP_ID ||
    !env.GITHUB_APP_PRIVATE_KEY ||
    (props.installations.length === 0 && !props.repositories?.length)
  ) {
    return request
  }
  const credentials = { appID: env.GITHUB_APP_ID, privateKey: env.GITHUB_APP_PRIVATE_KEY }
  const installation = await installationFor(credentials, target.repository)
  if (installation === undefined || !GitHub.covers(props, installation, target.repository)) return request
  const token = await tokenFor(credentials, installation)
  const headers = new Headers(request.headers)
  headers.set(
    "authorization",
    target.auth === "bearer" ? `Bearer ${token}` : `Basic ${btoa(`x-access-token:${token}`)}`,
  )
  return new Request(request, { headers })
}

export const GitGateway = {
  async fetch(request: Request, env: GitGatewayEnv, ctx: { readonly props?: GitGatewayProps }): Promise<Response> {
    // If GitHub or Artifacts can't mint a token right now, public clones still work unsigned. Signing
    // throws before it touches the body, so the original request is still whole.
    const signed = await signGitRequest(request, env, ctx.props ?? { installations: [] }).catch((error: unknown) => {
      console.error(`Git gateway couldn't sign ${new URL(request.url).pathname}: ${String(error)}`)
      return request
    })
    // Redirects go back to git, so the token never follows one to another host.
    return fetch(signed, { redirect: "manual" })
  },
}

async function installationFor(credentials: GitHubApp.Credentials, repository: string) {
  const cached = repositories.get(repository)
  if (cached && Date.now() - cached.at < INSTALLATION_TTL_MS) return cached.installation
  const installation = await GitHubApp.repositoryInstallation(credentials, repository)
  repositories.set(repository, { installation, at: Date.now() })
  return installation
}

async function tokenFor(credentials: GitHubApp.Credentials, installation: GitHub.InstallationID) {
  const cached = tokens.get(installation)
  if (cached && cached.expiresAt - TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.token
  const minted = await GitHubApp.installationToken(credentials, installation)
  tokens.set(installation, minted)
  return minted.token
}

async function artifactsPasswordFor(
  ns: Artifacts.ArtifactsNamespace,
  repoName: string,
  scope: "read" | "write",
): Promise<string> {
  const key = `${repoName}:${scope}`
  const cached = artifactsTokens.get(key)
  if (cached && cached.expiresAt - ARTIFACTS_TOKEN_REFRESH_MARGIN_MS > Date.now()) return cached.password
  const handle = await Artifacts.withRetry(() => ns.get(repoName))
  try {
    const minted = await Artifacts.withRetry(() => handle.createToken(scope, ARTIFACTS_TOKEN_TTL_SECONDS))
    const password = Artifacts.basicAuthPassword(minted.plaintext)
    const expiresAt = minted.expiresAt ? Date.parse(minted.expiresAt) : Date.now() + ARTIFACTS_TOKEN_TTL_SECONDS * 1000
    artifactsTokens.set(key, { password, expiresAt })
    return password
  } finally {
    Artifacts.disposeHandle(handle)
  }
}
