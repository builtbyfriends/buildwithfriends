import { bindings, defineConfig, exports, triggers } from "cf/config"
import { BWF_CF } from "../cf-base.mjs"

export default defineConfig({
  accountId: BWF_CF.accountId(),
  worker: {
    name: "bwf-edge-gateway",
    entrypoint: "./src/index.ts",
    compatibilityDate: BWF_CF.compatibilityDate,
    compatibilityFlags: BWF_CF.compatibilityFlags,
    observability: BWF_CF.observability,
    placement: {
      region: "aws:us-east-1",
    },
    domains: ["app.bwf.chat"],
    triggers: [
      triggers.fetch({
        pattern: "*.bwf.software/*",
        zone: "bwf.software",
      }),
    ],
    exports: {
      BraidGitHubTokenService: exports.worker(),
      SecretVaultDO: exports.durableObject({
        storage: "sqlite",
      }),
    },
    env: {
      CF_VERSION_METADATA: bindings.versionMetadata(),
      BWF_FLAGS: bindings.text("braid-gate-chats"),
      APP_DOMAIN: bindings.text("app.bwf.chat"),
      PREVIEW_DOMAIN: bindings.text("bwf.software"),
      OPENAUTH_ISSUER_URL: bindings.text("https://auth.bwf.chat"),
      OPENAUTH_CLIENT_ID: bindings.text("bwf-edge-gateway"),
      EMAIL_FROM: bindings.text("invites@auth.buildwithfriends.dev"),
      EMAIL: bindings.sendEmail({}),
      TENANT_BLOBS: bindings.r2({
        name: "bwf-tenant-blobs-dev",
      }),
      // The BWF GitHub App. GITHUB_APP_PRIVATE_KEY and GITHUB_APP_CLIENT_SECRET are Worker secrets;
      // GITHUB_APP_CLIENT_ID is set beside them. Without all five, GitHub routes answer "not set up".
      GITHUB_APP_ID: bindings.text(BWF_CF.githubAppId()),
      GITHUB_APP_SLUG: bindings.text("buildwf"),
      // The Fly app bwf-voice. VOICE_SIGNING_SECRET is a Worker secret, the same value as BWF_VOICE_TOKEN_SECRET there.
      VOICE_URL: bindings.text("wss://voice.bwf.chat"),
      // Braid on Fly, where Changes comes from. BRAID_KEY, BRAID_ACCESS_CLIENT_ID and BRAID_ACCESS_CLIENT_SECRET
      // are Worker secrets. Cloudflare Access lets that pair reach only list_repos, list_changes and get_change.
      BRAID_URL: bindings.text("https://braid-bwf.buildwithfriends.dev"),
      // Braid Hub, which runs the workflows. BRAID_RUNS_KEY is a Worker secret: an agent key that can only read.
      BRAID_RUNS_URL: bindings.text("https://braid.buildwithfriends.dev"),
      // Where `bwf land` lands one repository. BRAID_GATE_KEY is a Worker secret: the gate's BRAID_READ_TOKEN.
      BRAID_GATE_URL: bindings.text("https://bwf-braid-gate.buildwithfriends.workers.dev"),
      BRAID_GATE_REPO: bindings.text("builtbyfriends/buildwithfriends"),
      HYPERDRIVE: bindings.hyperdrive({
        id: BWF_CF.hyperdriveId(),
      }),
      OPENCODE_TENANT: bindings.durableObject({
        worker: "bwf-tenant-opencode",
        exportName: "TenantOpenCodeDO",
      }),
      SOCIAL_TENANT: bindings.durableObject({
        worker: "bwf-tenant-social",
        exportName: "TenantSocialDO",
      }),
      APP_SANDBOX: bindings.durableObject({
        worker: "bwf-app-sandbox",
        exportName: "AppSandboxDO",
      }),
      USER_HUB: bindings.durableObject({
        worker: "bwf-user-hub",
        exportName: "UserHubDO",
      }),
      SECRET_VAULT: bindings.durableObject({
        worker: "bwf-edge-gateway",
        exportName: "SecretVaultDO",
      }),
    },
  },
})
