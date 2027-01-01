import cloudflare from "@cloudflare/oxlint-config"
import { defineConfig } from "oxlint"

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  options: {
    typeAware: true,
    typeCheck: false,
  },
  rules: {
    "no-restricted-globals": [
      "error",
      {
        name: "Reflect",
        message: "Use typed property access or direct invocation. Suppress this rule only for genuine reflection.",
      },
    ],

    // BWF/OpenCode `export * as Foo from "./foo.js"` namespace convention.
    "import/no-self-import": "off",

    // Cosmetic / style / micro-idiom rules that add agent churn without catching real bugs.
    curly: "off",
    "prefer-const": "off",
    "typescript/array-type": "off",
    "import/consistent-type-specifier-style": "off",
    "@nkzw/no-instanceof": "off",
    "unicorn/catch-error-name": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/no-hex-escape": "off",
    "unicorn/no-typeof-undefined": "off",
    "unicorn/numeric-separators-style": "off",
    "unicorn/prefer-at": "off",
    "unicorn/prefer-dom-node-append": "off",
    "unicorn/prefer-import-meta-properties": "off",
    "unicorn/prefer-native-coercion-functions": "off",
    "unicorn/prefer-number-properties": "off",
    "unicorn/prefer-single-call": "off",
    "unicorn/prefer-string-raw": "off",
    "unicorn/prefer-string-replace-all": "off",
  },
  overrides: [
    {
      files: ["packages/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/services/**",
                  "@bwf/api",
                  "@bwf/auth",
                  "@bwf/chat",
                  "@bwf/ai",
                  "@bwf/users",
                  "@bwf/app-sandbox",
                  "@bwf/agent-cli-runner",
                  "@bwf/braid-gate",
                  "@bwf/qa-mailbox",
                ],
                message: "packages/* must never import from services/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/schema/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@bwf/*",
                  "**/packages/core/**",
                  "**/packages/db/**",
                  "**/packages/protocol/**",
                  "**/services/**",
                ],
                message:
                  "packages/schema is the root contract layer and must not import other @bwf/* packages or services.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/protocol/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@bwf/core",
                  "@bwf/core/*",
                  "@bwf/db",
                  "@bwf/db/*",
                  "@bwf/client",
                  "@bwf/client/*",
                  "**/packages/core/**",
                  "**/packages/db/**",
                  "**/services/**",
                ],
                message:
                  "packages/protocol may depend only on @bwf/schema, never @bwf/core, @bwf/db, @bwf/client, or services/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/core/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@bwf/db",
                  "@bwf/db/*",
                  "@bwf/client",
                  "@bwf/client/*",
                  "@bwf/protocol",
                  "@bwf/protocol/*",
                  "drizzle-orm",
                  "drizzle-orm/*",
                  "pg",
                  "@openauthjs/openauth",
                  "@openauthjs/openauth/*",
                  "**/packages/db/**",
                  "**/services/**",
                ],
                message:
                  "packages/core must remain DB/OpenAuth-free and never import @bwf/db, @bwf/client, @bwf/protocol, or services/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/db/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: ["@bwf/client", "@bwf/client/*", "@bwf/protocol", "@bwf/protocol/*", "**/services/**"],
                message:
                  "packages/db may depend only on @bwf/schema and @bwf/core, never @bwf/client, @bwf/protocol, or services/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["packages/client/src/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "@bwf/core",
                  "@bwf/core/*",
                  "@bwf/db",
                  "@bwf/db/*",
                  "**/packages/core/**",
                  "**/packages/db/**",
                  "**/services/**",
                ],
                message:
                  "packages/client must only depend on @bwf/schema and @bwf/protocol, never @bwf/core, @bwf/db, or services/*.",
              },
            ],
          },
        ],
      },
    },
    {
      files: ["services/**"],
      rules: {
        "no-restricted-imports": [
          "error",
          {
            patterns: [
              {
                group: [
                  "**/services/**",
                  "**/script/**",
                  "../../**/src/**",
                  "../../**/container/**",
                  "@bwf/api",
                  "@bwf/auth",
                  "@bwf/chat",
                  "@bwf/ai",
                  "@bwf/users",
                  "@bwf/app-sandbox",
                  "@bwf/agent-cli-runner",
                  "@bwf/braid-gate",
                  "@bwf/qa-mailbox",
                ],
                message:
                  "Services (src and tests) must not import across sibling services/* or script/*; hoist shared code into packages/*.",
              },
            ],
          },
        ],
      },
    },
  ],
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    "**/.build",
    "**/*.d.ts",
    ".agents/**",
    ".opencode/**",
    "services/braid-hub/web/*.min.js",
  ],
})
