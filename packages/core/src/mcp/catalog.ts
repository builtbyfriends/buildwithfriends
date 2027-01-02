export * as McpCatalog from "./catalog.js"

export type DomainID = "account" | "spaces" | "projects" | "issues" | "changes" | "attention" | "secrets"

export interface ToolAnnotations {
  readonly readOnlyHint: boolean
  readonly destructiveHint: boolean
  readonly idempotentHint: boolean
  readonly openWorldHint: boolean
}

export type JsonSchemaValue =
  | string
  | number
  | boolean
  | null
  | ReadonlyArray<JsonSchemaValue>
  | { readonly [key: string]: JsonSchemaValue }

export interface McpToolDefinition {
  readonly name: string
  readonly description: string
  readonly annotations: ToolAnnotations
  readonly _meta?: { readonly [key: string]: JsonSchemaValue }
  readonly inputSchema: { readonly [key: string]: JsonSchemaValue }
}

export interface CatalogToolDefinition extends McpToolDefinition {
  readonly domain: DomainID
}

export interface DomainInfo {
  readonly id: DomainID
  readonly title: string
  readonly summary: string
}

export const MCP_DOMAINS: ReadonlyArray<DomainInfo> = [
  {
    id: "account",
    title: "Account & Linked Emails",
    summary:
      "List, link (via 6-digit code), set optional per-email display names/usernames, and unlink emails on your BWF account.",
  },
  {
    id: "spaces",
    title: "Spaces",
    summary: "List workspaces accessible to the current token and discover target_space_id values.",
  },
  {
    id: "projects",
    title: "Projects",
    summary: "List, inspect, create, update, and delete BWF projects within a space.",
  },
  {
    id: "issues",
    title: "Issues",
    summary: "List, read, create/update (CAS), comment on, and cancel/archive BWF issues.",
  },
  {
    id: "changes",
    title: "Changes & Runs (Braid)",
    summary: "Inspect Braid changes, CI/deploy/release runs, active locks, and scrubbed workflow logs.",
  },
  {
    id: "attention",
    title: "Attention Inbox",
    summary: "Post decision cards, update live checklists, poll signed resolutions, and read standing preferences.",
  },
  {
    id: "secrets",
    title: "Secrets Vault",
    summary:
      "Find, blindly generate PQ keys, request blind human input, share by email, rotate, audit, and bind phantom tokens into sandboxes.",
  },
]

const DOMAIN_IDS = new Set<string>(MCP_DOMAINS.map((d) => d.id))

export const MCP_SURFACE_TOOLS: ReadonlyArray<McpToolDefinition> = [
  {
    name: "discover_tools",
    description:
      "Discover BWF MCP tools using progressive disclosure across domains (account, spaces, projects, issues, changes, attention, secrets). Call with no arguments for a compact domain overview; pass domain, query, or tool/tools to load full input schemas on demand.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        domain: {
          type: "string",
          enum: ["account", "spaces", "projects", "issues", "changes", "attention", "secrets"],
          description: "Load tools in a specific domain.",
        },
        query: {
          type: "string",
          description: "Case-insensitive keyword search across tool names, domains, and descriptions.",
        },
        tool: {
          type: "string",
          description: "Exact tool name to inspect with its full inputSchema.",
        },
        tools: {
          type: "array",
          items: { type: "string" },
          description: "List of exact tool names to inspect with their full inputSchemas.",
        },
        include_schema: {
          type: "boolean",
          description: "Include full inputSchema in filtered results (defaults to true when filtering).",
        },
      },
    },
  },
  {
    name: "call_tool",
    description:
      "Execute any BWF MCP tool discovered via discover_tools. Pass the exact tool name and its arguments object.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["name"],
      properties: {
        name: {
          type: "string",
          minLength: 1,
          description: "Exact name of a catalog tool discovered via discover_tools.",
        },
        arguments: {
          type: "object",
          description: "Arguments object matching the tool's inputSchema.",
        },
      },
    },
  },
]

export const MCP_CATALOG_TOOLS: ReadonlyArray<CatalogToolDefinition> = [
  {
    domain: "account",
    name: "list_linked_emails",
    description:
      "List all verified email addresses linked to your BWF account, including primary status and optional per-email display names.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    domain: "account",
    name: "request_email_link_code",
    description: "Send a 6-digit verification code to an email address so it can be linked to your BWF account.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["email"],
      properties: {
        email: { type: "string", minLength: 3 },
      },
    },
  },
  {
    domain: "account",
    name: "verify_email_link",
    description:
      "Verify a 6-digit code to link an email address to your BWF account (optionally setting a per-email display_name/username). Automatically merges any duplicate BWF account on that email.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["email", "code"],
      properties: {
        email: { type: "string", minLength: 3 },
        code: { type: "string", minLength: 6, maxLength: 6 },
        display_name: { type: "string", description: "Optional display name / username for this linked email." },
      },
    },
  },
  {
    domain: "account",
    name: "update_linked_email",
    description: "Update a linked email's optional display_name (pass null to clear) or set is_primary=true.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["email"],
      properties: {
        email: { type: "string", minLength: 3 },
        display_name: { type: ["string", "null"] },
        is_primary: { type: "boolean" },
      },
    },
  },
  {
    domain: "account",
    name: "unlink_email",
    description: "Unlink a non-primary email address from your BWF account.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["email"],
      properties: {
        email: { type: "string", minLength: 3 },
      },
    },
  },
  {
    domain: "spaces",
    name: "list_spaces",
    description:
      "List BWF spaces accessible to the current agent token (returns id, slug, name, and role). Use the returned id as target_space_id on space-scoped calls.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    domain: "spaces",
    name: "search_workspace",
    description:
      "Ultra-fast full-text search across everything in a BWF space (messages, channels, projects, issues, issue comments, board cards, Linear documents, changes, commits, repo files, project room messages, memory files, decisions, attention items, media, and members). Returns compact ranked hits with a cached `searchID` for instant pagination via `offset`.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: {
        target_space_id: { type: "string" },
        query: { type: "string", minLength: 1 },
        kinds: {
          type: "array",
          items: {
            type: "string",
            enum: [
              "channel",
              "project",
              "issue",
              "change",
              "card",
              "decision",
              "document",
              "memory",
              "file",
              "commit",
              "member",
              "attention",
              "thread",
              "message",
              "room_message",
              "issue_comment",
              "media",
            ],
          },
        },
        scope_id: { type: "string" },
        author: { type: "string" },
        after: { type: "number" },
        before: { type: "number" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        offset: { type: "integer", minimum: 0 },
        search_id: { type: "string" },
      },
    },
  },
  {
    domain: "projects",
    name: "list_projects",
    description:
      "List projects in a BWF space, optionally filtered by lifecycle status (planned, in_progress, paused, completed, canceled) or text query.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        status: {
          type: "array",
          items: { type: "string", enum: ["planned", "in_progress", "paused", "completed", "canceled"] },
        },
        query: { type: "string" },
      },
    },
  },
  {
    domain: "projects",
    name: "get_project",
    description: "Fetch full details for one BWF project by ID (prj_*) or slug, including instructions and repo.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        target_space_id: { type: "string" },
        project: { type: "string", minLength: 1, description: "Project ID (prj_*) or slug." },
      },
    },
  },
  {
    domain: "projects",
    name: "create_project",
    description:
      "Create a new BWF project in a space with name, slug, and optional status, summary, instructions, or repo.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["name", "slug"],
      properties: {
        target_space_id: { type: "string" },
        name: { type: "string", minLength: 1 },
        slug: { type: "string", minLength: 1 },
        status: { type: "string", enum: ["planned", "in_progress", "paused", "completed", "canceled"] },
        summary: { type: "string" },
        instructions: { type: "string" },
        repo: { type: "string", description: "GitHub repository in owner/name format." },
      },
    },
  },
  {
    domain: "projects",
    name: "update_project",
    description:
      "Update a BWF project by ID (prj_*) or slug. Supports changing name, status, summary, instructions, or repo (pass null to clear nullable fields).",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        target_space_id: { type: "string" },
        project: { type: "string", minLength: 1, description: "Project ID (prj_*) or slug." },
        name: { type: "string", minLength: 1 },
        status: { type: "string", enum: ["planned", "in_progress", "paused", "completed", "canceled"] },
        summary: { type: ["string", "null"] },
        instructions: { type: ["string", "null"] },
        repo: { type: ["string", "null"] },
      },
    },
  },
  {
    domain: "projects",
    name: "delete_project",
    description:
      "Delete a BWF project by ID (prj_*) or slug. Unassigns any issues linked to the project without deleting the issues.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["project"],
      properties: {
        target_space_id: { type: "string" },
        project: { type: "string", minLength: 1, description: "Project ID (prj_*) or slug." },
      },
    },
  },
  {
    domain: "issues",
    name: "list_issues",
    description:
      "List issues in a BWF space, optionally filtered by project (ID, slug, 'all', or 'none'), status, priority, assignee, labels, parentIssueID, or search query.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        project: { type: "string" },
        status: { type: "array", items: { type: "string" } },
        priority: { type: "array", items: { oneOf: [{ type: "integer" }, { type: "string" }] } },
        assignee: { type: "string" },
        labels: { type: "array", items: { type: "string" } },
        parentIssueID: { type: "string" },
        query: { type: "string" },
        includeCompleted: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 200 },
      },
    },
  },
  {
    domain: "issues",
    name: "get_issue",
    description:
      "Fetch complete details for one BWF issue by UUID or human key (e.g. 'DSK-41'), including sub-issues and comments.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        target_space_id: { type: "string" },
        id: { type: "string", minLength: 1 },
        includeComments: { type: "boolean" },
        includeSubIssues: { type: "boolean" },
      },
    },
  },
  {
    domain: "issues",
    name: "save_issue",
    description:
      "Create a new BWF issue (omit `id`, provide `title`) or partially update an existing issue (pass `id` or key like 'DSK-41' and `expectedVersion`). Accepts project ID or slug, human-friendly status names, priority 0..4 or names, and label names.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        id: { type: "string" },
        expectedVersion: { type: "integer" },
        title: { type: "string", minLength: 1 },
        description: { type: "string" },
        status: { type: "string" },
        priority: { oneOf: [{ type: "integer", minimum: 0, maximum: 4 }, { type: "string" }] },
        project: { type: ["string", "null"] },
        assignee: { type: ["string", "null"] },
        labels: { type: "array", items: { type: "string" } },
        addLabels: { type: "array", items: { type: "string" } },
        removeLabels: { type: "array", items: { type: "string" } },
        parentIssueID: { type: ["string", "null"] },
        branch: { type: ["string", "null"] },
        prURL: { type: ["string", "null"] },
        touchedScopes: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    domain: "issues",
    name: "comment_issue",
    description: "Post a markdown comment on a BWF issue by UUID or human key (e.g. 'DSK-41').",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["issueID", "body"],
      properties: {
        target_space_id: { type: "string" },
        issueID: { type: "string", minLength: 1 },
        body: { type: "string", minLength: 1 },
      },
    },
  },
  {
    domain: "issues",
    name: "delete_issue",
    description: "Cancel (default) or archive a BWF issue using CAS `expectedVersion`.",
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id", "expectedVersion"],
      properties: {
        target_space_id: { type: "string" },
        id: { type: "string", minLength: 1 },
        expectedVersion: { type: "integer" },
        mode: { type: "string", enum: ["cancel", "archive"] },
      },
    },
  },
  {
    domain: "changes",
    name: "list_changes",
    description:
      "List recent changes visible to a space, from Braid and from its linked GitHub accounts (id, repo, title, status, author, updatedAt, diff counts, and run id).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max changes to return (default 25)." },
      },
    },
  },
  {
    domain: "changes",
    name: "get_change",
    description: "Fetch full details for one Braid change by ID, including commits, checks, proofs, and diff summary.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["change_id"],
      properties: {
        target_space_id: { type: "string" },
        change_id: { type: "string", minLength: 1, description: "Braid change ID." },
      },
    },
  },
  {
    domain: "changes",
    name: "list_runs",
    description:
      "List active and recent Braid CI/deploy/release runs and active locks visible to a space (run id, commit range, status, startedAt, and workflows with status/skip reasons).",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max runs to return (default 20)." },
      },
    },
  },
  {
    domain: "changes",
    name: "get_run",
    description:
      "Fetch full details for one Braid run by ID, including changed paths, workflows with run/skip reasons, jobs, steps, and annotations.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["run_id"],
      properties: {
        target_space_id: { type: "string" },
        run_id: { type: "string", minLength: 1, description: "Braid run ID." },
      },
    },
  },
  {
    domain: "changes",
    name: "get_run_log",
    description:
      "Read scrubbed workflow log output for a Braid run by run_id and workflow file (e.g. 'check.yml'), with optional byte offset.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["run_id", "workflow"],
      properties: {
        target_space_id: { type: "string" },
        run_id: { type: "string", minLength: 1, description: "Braid run ID." },
        workflow: { type: "string", minLength: 1, description: "Workflow file name (e.g. 'check.yml')." },
        offset: { type: "integer", minimum: 0, description: "Byte offset to read from (default 0)." },
      },
    },
  },
  {
    domain: "changes",
    name: "list_repo_files",
    description: "List files and directories in a repository connected via the space's Braid source.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["repo"],
      properties: {
        target_space_id: { type: "string" },
        repo: { type: "string", minLength: 1, description: "Repository full name (owner/repo)." },
        path: { type: "string", description: "Directory path inside the repository (default root)." },
        ref: { type: "string", description: "Optional git ref or commit SHA (default trunk head)." },
      },
    },
  },
  {
    domain: "changes",
    name: "read_repo_file",
    description:
      "Read a file (with optional 1-based line slice) from a repository connected via the space's Braid source.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["repo", "path"],
      properties: {
        target_space_id: { type: "string" },
        repo: { type: "string", minLength: 1, description: "Repository full name (owner/repo)." },
        path: { type: "string", minLength: 1, description: "File path inside the repository." },
        ref: { type: "string", description: "Optional git ref or commit SHA (default trunk head)." },
        start_line: { type: "integer", minimum: 1, description: "1-based starting line (default 1)." },
        end_line: { type: "integer", minimum: 1, description: "1-based ending line (default start_line + 249)." },
      },
    },
  },
  {
    domain: "changes",
    name: "search_repo_code",
    description: "Search tracked text files in a repository connected via the space's Braid source.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["repo", "query"],
      properties: {
        target_space_id: { type: "string" },
        repo: { type: "string", minLength: 1, description: "Repository full name (owner/repo)." },
        query: { type: "string", minLength: 1, description: "Fixed-string search query." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max hits to return (default 30)." },
      },
    },
  },
  {
    domain: "attention",
    name: "post_decision",
    description: "Post an idempotent decision card to the user or space Attention Inbox with durable 30-day retention.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["dedup_key", "title", "context", "options"],
      properties: {
        dedup_key: { type: "string", minLength: 1 },
        title: { type: "string", minLength: 1 },
        context: { type: "string" },
        options: {
          type: "array",
          minItems: 1,
          items: {
            type: "object",
            required: ["id", "label"],
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              recommended: { type: "boolean" },
            },
          },
        },
        urgency: { type: "number", enum: [2, 5, 7, 9] },
        target_space_id: { type: "string" },
        expires_in_s: { type: "number", minimum: 1 },
      },
    },
  },
  {
    domain: "attention",
    name: "update_checklist",
    description:
      "Idempotently update an attention card's live CONTEXT (<=45 words) and DONE steps (<=6 items) by dedup_key.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["dedup_key", "context", "done_steps"],
      properties: {
        dedup_key: { type: "string", minLength: 1 },
        title: { type: "string" },
        context: { type: "string" },
        done_steps: {
          type: "array",
          items: {
            type: "object",
            required: ["text", "state"],
            properties: {
              text: { type: "string" },
              state: { type: "string", enum: ["done", "active", "pending"] },
            },
          },
        },
        status: { type: "string", enum: ["needs_you", "in_progress", "later", "done"] },
        target_space_id: { type: "string" },
      },
    },
  },
  {
    domain: "attention",
    name: "poll_decision",
    description: "Poll a durable MCP decision handle or dedup_key for its current status and signed human resolution.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      properties: {
        handle: { type: "string" },
        dedup_key: { type: "string" },
        target_space_id: { type: "string" },
      },
    },
  },
  {
    domain: "attention",
    name: "read_standing_preferences",
    description:
      "Read human-authored standing preferences (feedback/user memory rules) for personal, space, or all scopes.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["scope"],
      properties: {
        scope: { type: "string", enum: ["space", "personal", "all"] },
        space_id: { type: "string" },
        project_id: { type: "string" },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_find",
    description:
      "Batch fuzzy search for accessible BWF secrets and config entries (personal, shared by email, or space). Real secrets return only opaque handles and metadata—never secret values; non-secret kind='config' entries include their readable value.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["queries"],
      properties: {
        target_space_id: { type: "string" },
        queries: { type: "array", items: { type: "string" }, minItems: 1 },
      },
    },
  },
  {
    domain: "secrets",
    name: "config_get",
    description: "Read a non-secret config value (kind='config') by name or ID. Refuses real secrets.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["id_or_name"],
      properties: {
        target_space_id: { type: "string" },
        id_or_name: { type: "string", minLength: 1 },
      },
    },
  },
  {
    domain: "secrets",
    name: "config_set",
    description:
      "Create or update a non-secret config value (kind='config') that agents can read and display. Rejects secret-like values and never overwrites real secrets.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["name", "value"],
      properties: {
        target_space_id: { type: "string" },
        scope: { type: "string", enum: ["personal", "space"] },
        name: { type: "string", minLength: 1 },
        value: { type: "string", minLength: 1 },
        notes: { type: "string" },
        share_with_emails: { type: "array", items: { type: "string" } },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_generate",
    description:
      "Blindly generate a post-quantum secret (256-bit CSPRNG, ML-KEM-768, or ML-DSA-65) inside the BWF vault. Requires exact `allowed_hosts` and `rotation` metadata. Returns only opaque handle + public key.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["name", "kind", "algorithm", "allowed_hosts", "rotation"],
      properties: {
        target_space_id: { type: "string" },
        scope: { type: "string", enum: ["personal", "space"] },
        name: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["api_key", "web_login", "oauth_connection", "asymmetric_key", "symmetric_key"] },
        algorithm: {
          type: "string",
          enum: ["csprng-256-hex", "csprng-256-base64url", "csprng-256-password", "ml-kem-768", "ml-dsa-65"],
        },
        allowed_hosts: { type: "array", items: { type: "string" }, minItems: 1 },
        injection: { type: "object" },
        rotation: {
          type: "object",
          required: ["provider", "management_url", "strategy", "cadence_days"],
          properties: {
            provider: { type: "string" },
            external_id: { type: "string" },
            management_url: { type: "string" },
            api_endpoint: { type: "string" },
            strategy: { type: "string", enum: ["auto_api", "auto_internal", "manual_guided"] },
            cadence_days: { type: "integer", minimum: 1 },
          },
        },
        share_with_emails: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_request_input",
    description:
      "Request a human to supply an external secret without it ever entering chat context. Renders inline as an MCP App (`ui://terces/intake`) when supported, with a signed URL Elicitation (`SEP-1036`) fallback link.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: "ui://terces/intake" },
    },
    inputSchema: {
      type: "object",
      required: ["name", "kind", "allowed_hosts", "rotation"],
      properties: {
        target_space_id: { type: "string" },
        scope: { type: "string", enum: ["personal", "space"] },
        name: { type: "string", minLength: 1 },
        kind: { type: "string", enum: ["api_key", "web_login", "oauth_connection", "asymmetric_key", "symmetric_key"] },
        allowed_hosts: { type: "array", items: { type: "string" }, minItems: 1 },
        injection: { type: "object" },
        rotation: { type: "object", required: ["provider", "management_url", "strategy", "cadence_days"] },
        share_with_emails: { type: "array", items: { type: "string" } },
        notes: { type: "string" },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_bind_sandbox",
    description:
      "Bind opaque phantom-token placeholders (`terces_sec_*`) for one or more secrets into a Build channel's `AppSandboxDO` `SecretGateway` so the sandbox can call allowed hosts without ever seeing raw credentials.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    inputSchema: {
      type: "object",
      required: ["sandbox_key", "secret_ids"],
      properties: {
        target_space_id: { type: "string" },
        sandbox_key: { type: "string", minLength: 1 },
        secret_ids: { type: "array", items: { type: "string" }, minItems: 1 },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_share",
    description:
      "Share a secret with another BWF user by email (e.g. `alice@bwf.chat`), space, or agent. Defaults to `['use']` capability so recipients can use the secret without viewing plaintext.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: "ui://terces/share" },
    },
    inputSchema: {
      type: "object",
      required: ["secret_id"],
      properties: {
        target_space_id: { type: "string" },
        secret_id: { type: "string", minLength: 1 },
        grantee_email: { type: "string" },
        grantee_space_id: { type: "string" },
        grantee_agent_id: { type: "string" },
        capabilities: { type: "array", items: { type: "string", enum: ["use", "rotate", "share", "reveal"] } },
        expires_in_s: { type: "integer", minimum: 60 },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_rotate",
    description:
      "Rotate a secret using its registered rotation strategy (`auto_internal` blind PQ rotation, `auto_api`, or `manual_guided` returning exact `management_url`). Never exposes plaintext.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: { resourceUri: "ui://terces/rotation" },
    },
    inputSchema: {
      type: "object",
      required: ["secret_id"],
      properties: {
        target_space_id: { type: "string" },
        secret_id: { type: "string", minLength: 1 },
        algorithm: {
          type: "string",
          enum: ["csprng-256-hex", "csprng-256-base64url", "csprng-256-password", "ml-kem-768", "ml-dsa-65"],
        },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_audit",
    description:
      "Audit accessible secrets for overdue rotations, duplicate names, static-vs-dynamic ratios, and optional offboarding rotation queues for a revoked BWF email.",
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    _meta: {
      ui: { resourceUri: "ui://terces/rotation" },
      "com.google.antigravity/ui": {
        entrypoints: [{ type: "aux_pane", title: "BWF Secrets" }],
      },
    },
    inputSchema: {
      type: "object",
      properties: {
        target_space_id: { type: "string" },
        revoked_email: { type: "string" },
      },
    },
  },
  {
    domain: "secrets",
    name: "secret_app_complete_intake",
    description:
      "App-only MCP tool called exclusively by the `ui://terces/intake` MCP App iframe to seal a human-entered or blindly generated PQ secret without exposing it to the model.",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    _meta: {
      ui: { visibility: ["app"] },
    },
    inputSchema: {
      type: "object",
      required: ["token"],
      properties: {
        token: { type: "string", minLength: 1 },
        value: { type: "string" },
        generate_algorithm: {
          type: "string",
          enum: ["csprng-256-hex", "csprng-256-base64url", "csprng-256-password", "ml-kem-768", "ml-dsa-65"],
        },
      },
    },
  },
]

const TOOL_BY_NAME = new Map<string, CatalogToolDefinition>(MCP_CATALOG_TOOLS.map((tool) => [tool.name, tool]))

export function getCatalogTool(name: string): CatalogToolDefinition | undefined {
  return TOOL_BY_NAME.get(name)
}

export function isDomainID(value: string): value is DomainID {
  return DOMAIN_IDS.has(value)
}

export function formatToolMode(annotations: ToolAnnotations): string {
  const flags = [
    annotations.readOnlyHint ? "read-only" : undefined,
    annotations.destructiveHint ? "destructive" : undefined,
    annotations.idempotentHint ? "idempotent" : undefined,
  ].filter((flag): flag is string => flag !== undefined)
  return flags.length > 0 ? flags.join(", ") : "mutating"
}

function summarizeTool(tool: CatalogToolDefinition, includeSchema: boolean) {
  const base = {
    name: tool.name,
    domain: tool.domain,
    mode: formatToolMode(tool.annotations),
    description: tool.description,
  }
  if (!includeSchema) return base
  return {
    ...base,
    annotations: tool.annotations,
    inputSchema: tool.inputSchema,
  }
}

export function discoverTools(input: {
  readonly domain?: string
  readonly query?: string
  readonly tool?: string
  readonly tools?: ReadonlyArray<string>
  readonly includeSchema?: boolean
}) {
  const requestedNames = [
    ...(input.tool?.trim() ? [input.tool.trim()] : []),
    ...(input.tools ?? []).map((name) => name.trim()).filter(Boolean),
  ]

  if (requestedNames.length > 0) {
    const found: Array<ReturnType<typeof summarizeTool>> = []
    const notFound: Array<string> = []
    const seen = new Set<string>()
    for (const name of requestedNames) {
      if (seen.has(name)) continue
      seen.add(name)
      const match = TOOL_BY_NAME.get(name)
      if (!match) {
        notFound.push(name)
        continue
      }
      found.push(summarizeTool(match, input.includeSchema ?? true))
    }
    return {
      mode: "detail" as const,
      count: found.length,
      tools: found,
      not_found: notFound.length > 0 ? notFound : undefined,
    }
  }

  const domainFilter = input.domain?.trim().toLowerCase()
  const queryFilter = input.query?.trim().toLowerCase()

  if (!domainFilter && !queryFilter) {
    return {
      mode: "overview" as const,
      total_tools: MCP_CATALOG_TOOLS.length,
      domains: MCP_DOMAINS.map((domain) => ({
        id: domain.id,
        title: domain.title,
        summary: domain.summary,
        tools: MCP_CATALOG_TOOLS.flatMap((t) =>
          t.domain === domain.id ? [{ name: t.name, mode: formatToolMode(t.annotations) }] : [],
        ),
      })),
      hint: "Call discover_tools with `domain`, `query`, or `tool` to load full inputSchema, then execute via `call_tool`.",
    }
  }

  const includeSchema = input.includeSchema ?? true
  const matches = MCP_CATALOG_TOOLS.filter((tool) => {
    if (domainFilter && tool.domain !== domainFilter) return false
    if (!queryFilter) return true
    const haystack = `${tool.name} ${tool.domain} ${tool.description}`.toLowerCase()
    return queryFilter.split(/\s+/u).every((term) => haystack.includes(term))
  })

  return {
    mode: "search" as const,
    domain: domainFilter || undefined,
    query: queryFilter ? input.query?.trim() : undefined,
    count: matches.length,
    tools: matches.map((t) => summarizeTool(t, includeSchema)),
  }
}
