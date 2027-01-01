// Shared Cloudflare Workers configuration defaults for BWF services.
// Public Cloudflare and GitHub App IDs default to production values and can be
// overridden via environment variables so `bun run deploy:services` works with zero env vars.

export function envOrDefault(name, fallback) {
  return process.env[name]?.trim() || fallback
}

export const BWF_CF = {
  accountId: () => envOrDefault("CLOUDFLARE_ACCOUNT_ID", "e2c844d4dfb413db0306afbe8e3f6403"),
  hyperdriveId: () => envOrDefault("CLOUDFLARE_HYPERDRIVE_ID", "a73d947ae008495bb9c73d33282d1974"),
  authKvId: () => envOrDefault("CLOUDFLARE_AUTH_KV_ID", "d6e8eb28afe049f3a262b1a0504e6dfb"),
  githubAppId: () => envOrDefault("GITHUB_APP_ID", "6035693"),
  compatibilityDate: "2026-12-20",
  compatibilityFlags: ["nodejs_compat"],
  observability: {
    enabled: true,
    // Some URLs carry sign-in tokens and OAuth codes.
    redactQueryString: true,
    logs: {
      enabled: true,
      persist: false,
      destinations: ["bwf-axiom-logs-prod"],
    },
    traces: {
      enabled: true,
      persist: false,
      destinations: ["bwf-axiom-traces-prod"],
    },
  },
}
