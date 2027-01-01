# Issues Wire Contract (Backend ↔ Desktop Frontend)

Canonical contract between the TypeScript backend (`@bwf/schema/issue`, `services/chat/src/issue/store.ts`, `services/chat/src/issue-routes.ts`, `services/ai/src/issues.ts`) and the Blood desktop client (`packages/seven`, `packages/desktop`).

All public issue routes are served by `TenantSocialDO` under `/t/:tenantID/social/...` (forwarded by `services/api` with `x-bwf-tenant-role` and `x-bwf-user-id`).

---

## 1. Canonical Types & Enums

- **`IssueStatus`** (6 fixed states): `"queued" | "working" | "needs_you" | "blocked" | "done" | "canceled"`
- **`IssuePriority`** (Linear integer scale): `0` (None), `1` (Urgent), `2` (High), `3` (Medium), `4` (Low)
- **`ProjectStatus`** (on `Project.Info` in `packages/schema/src/project.ts`): `"planned" | "in_progress" | "paused" | "completed" | "canceled"` (optional, defaults to `"in_progress"`), plus optional `summary?: string` (1-line human summary).

### `Issue` JSON Shape

```json
{
  "id": "iss_01...",
  "projectID": "prj_01...",
  "key": "DSK-41",
  "title": "Wire Kanban drag-and-drop",
  "description": "Markdown body...",
  "status": "working",
  "priority": 2,
  "assigneeID": "usr_01...",
  "labelIDs": ["lbl_01..."],
  "parentIssueID": "iss_00...",
  "linkedThreadID": "thd_01...",
  "branch": "feat/kanban-dnd",
  "prURL": "https://github.com/...",
  "linearURL": "https://linear.app/...",
  "touchedScopes": ["packages/desktop/src/issues.blood"],
  "sortOrder": "a0",
  "version": 3,
  "syncSeq": 14,
  "archivedAt": null,
  "createdAt": 1766900000000,
  "updatedAt": 1766900500000
}
```

_(Optional fields are omitted when unset; `projectID` is omitted for space-level triage issues. `linearURL` is set while the issue is linked to one in Linear, and `key` is then the key it has there. An issue that got another key is still found by its old one.)_

### `IssueLabel` & `IssueLabelGroup`

```json
{ "id": "lbl_01...", "name": "desktop", "color": "#6366f1", "groupID": "lbg_01...", "createdAt": 1766900000000 }
{ "id": "lbg_01...", "name": "Area", "exclusive": true, "createdAt": 1766900000000 }
```

### `IssueComment`

```json
{
  "id": "icm_01...",
  "issueID": "iss_01...",
  "authorID": "usr_01...",
  "authorRole": "user",
  "authorName": "Only for someone in Linear who is not in the space",
  "body": "Markdown comment",
  "createdAt": 1766900000000,
  "updatedAt": 1766900000000
}
```

### `ProjectIssueStats`

```json
{ "projectID": "prj_01...", "total": 8, "done": 5, "working": 2, "needsYou": 1, "blocked": 0, "queued": 0 }
```

_(`canceled` and archived issues are excluded from `total`.)_

---

## 2. Public HTTP Routes (`/t/:tenantID/social/...`)

### Issues

| Method   | Path               | Body / Query                                                                                                                                                                                                                                                                                                      | Response                                                                |
| :------- | :----------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------- |
| `GET`    | `/issues`          | Query: `projectID` (`prj_*` / `none` / `all`), `status` (csv/repeated), `priority` (csv/repeated), `assigneeID` (`usr_*` / `unassigned`), `labelID` (csv/repeated; accepts `LabelGroupID` to match all children), `parentIssueID`, `q`, `includeCanceled=1`, `includeArchived=1`, `sinceSeq=<int>`, `limit=<int>` | `200 { headSeq, issues, deletedIDs?, labels, labelGroups, totalCount }` |
| `POST`   | `/issues`          | `{ title, projectID?, keyPrefix?, description?, status?, priority?, assigneeID?, labelIDs?, parentIssueID?, linkedThreadID?, branch?, prURL?, touchedScopes?, sortOrder? }`                                                                                                                                       | `201 Issue`                                                             |
| `GET`    | `/issues/:idOrKey` | Accepts `iss_*` or case-insensitive key (`DSK-41`)                                                                                                                                                                                                                                                                | `200 { issue, subIssues, comments }`                                    |
| `PATCH`  | `/issues/:idOrKey` | `{ expectedVersion?, projectID?, title?, description?, status?, priority?, assigneeID?, labelIDs?, addLabelIDs?, removeLabelIDs?, parentIssueID?, linkedThreadID?, branch?, prURL?, touchedScopes?, sortOrder?, archivedAt? }`                                                                                    | `200 Issue` or `409 Conflict`                                           |
| `POST`   | `/issues/batch`    | `{ items: [{ id, expectedVersion?, projectID?, title?, description?, status?, priority?, assigneeID?, labelIDs?, addLabelIDs?, removeLabelIDs?, parentIssueID?, sortOrder?, archivedAt? }] }`                                                                                                                     | `200 { issues, syncSeq }` or `409 Conflict`                             |
| `DELETE` | `/issues/:idOrKey` | Query: `?mode=cancel\|archive\|delete&expectedVersion=<int>` (default `cancel`)                                                                                                                                                                                                                                   | `200 { ok, id, key, mode, syncSeq, issue? }`                            |

### Comments

| Method   | Path                                   | Body       | Response                    |
| :------- | :------------------------------------- | :--------- | :-------------------------- |
| `POST`   | `/issues/:idOrKey/comments`            | `{ body }` | `201 IssueComment`          |
| `PATCH`  | `/issues/:idOrKey/comments/:commentID` | `{ body }` | `200 IssueComment`          |
| `DELETE` | `/issues/:idOrKey/comments/:commentID` | —          | `200 { deleted: true, id }` |

### Labels, Label Groups & Project Stats

| Method   | Path                     | Body                          | Response                                      |
| :------- | :----------------------- | :---------------------------- | :-------------------------------------------- |
| `GET`    | `/labels`                | —                             | `200 { labels, labelGroups, headSeq }`        |
| `POST`   | `/labels`                | `{ name, color?, groupID? }`  | `201 IssueLabel`                              |
| `PATCH`  | `/labels/:labelID`       | `{ name?, color?, groupID? }` | `200 IssueLabel`                              |
| `DELETE` | `/labels/:labelID`       | —                             | `200 { deleted: true, id }`                   |
| `GET`    | `/label-groups`          | —                             | `200 { labelGroups, headSeq }`                |
| `POST`   | `/label-groups`          | `{ name, exclusive? }`        | `201 IssueLabelGroup`                         |
| `DELETE` | `/label-groups/:groupID` | —                             | `200 { deleted: true, id }`                   |
| `GET`    | `/projects/stats`        | —                             | `200 { stats: ProjectIssueStats[], headSeq }` |

### Connection to Linear

Everyone in the space can read the status. The other routes need `tenant.manage`.

| Method   | Path                                 | Body                           | Response                                                                                                                                                |
| :------- | :----------------------------------- | :----------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET`    | `/linear`                            | —                              | `200 Linear.Status` (`packages/schema/src/linear.ts`)                                                                                                   |
| `POST`   | `/linear/connect`                    | —                              | `200 { url }`, Linear's page to sign in on. It leads back to `/api/linear/callback`                                                                     |
| `POST`   | `/linear/key`                        | `{ key }` (a personal API key) | `200 Linear.Status`                                                                                                                                     |
| `GET`    | `/linear/teams`                      | —                              | `200 { teams }`                                                                                                                                         |
| `POST`   | `/linear/team`                       | `{ teamID }`                   | `200 Linear.Status`, and the import starts                                                                                                              |
| `PATCH`  | `/linear`                            | `{ sendExisting }`             | `200 Linear.Status`                                                                                                                                     |
| `POST`   | `/linear/sync`                       | —                              | `200 Linear.Status` after a sync                                                                                                                        |
| `DELETE` | `/linear`                            | —                              | `200 Linear.Status`                                                                                                                                     |
| `GET`    | `/projects/:projectID/documents`     | —                              | `200 Linear.Document[]`: descriptions, updates, documents and links from Linear, without their text. Also in `/projects/:projectID/sync` as `documents` |
| `GET`    | `/projects/:projectID/documents/:id` | —                              | `200 { id, content }`, Markdown                                                                                                                         |

---

## 3. CAS `409 Conflict` Contract

Any `PATCH /issues/:idOrKey`, `POST /issues/batch`, or `DELETE /issues/:idOrKey` with a stale `expectedVersion` returns HTTP `409`:

```json
{
  "error": "version_conflict",
  "message": "Issue DSK-41 was modified (expected version 2, current version 3). Review `latest` and retry with expectedVersion=3.",
  "expectedVersion": 2,
  "currentVersion": 3,
  "latest": { "...full latest Issue JSON..." }
}
```

Client rollback should replace the local issue with `latest` and surface a non-blocking `notice` toast.

---

## 4. Realtime WebSocket Invalidation & Delta Sync

Every issue, label, label-group, comment, or project-unassign mutation broadcasts a frame over `TenantSocialDO` WebSocket:

```json
{
  "type": "events",
  "events": [{ "type": "issues.changed", "syncSeq": 14, "issueID": "iss_01...", "projectID": "prj_01..." }]
}
```

- On receiving `issues.changed` where `syncSeq > local_head_seq` (or on reconnect), call `GET /t/:tenantID/social/issues?sinceSeq=<local_head_seq>`.
- Merge returned `issues`, remove any `deletedIDs`, replace `labels` & `labelGroups`, advance `local_head_seq = headSeq`, and re-apply any still-in-flight optimistic ops on top.
- `{ "type": "project.changed", "projectID", "resource": "documents" }` says that what a project has from Linear changed.
- `{ "type": "linear.changed" }` says that the connection to Linear changed: read `GET /linear` again if it shows.
- Note: `GET /t/:tenantID/social/projects/:projectID/sync` (`projectSnapshot`) now emits `"issues": [...]` instead of `"cards": [...]`.

---

## 5. Base62 Fractional Indexing Test Vectors

Both `packages/core/src/issue/fractional-index.ts` (TypeScript) and `packages/desktop/src/fractional_index.blood` (Blood) use the Rocicorp `fractional-indexing` base62 alphabet (`0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz`) with deterministic secondary sort `(sortOrder ASC, id ASC)`.

Verified test vectors:

- `generateKeyBetween(null, null)` → `"a0"`
- `generateKeyBetween(null, "a0")` → `"Zz"`
- `generateKeyBetween("a0", null)` → `"a1"`
- `generateKeyBetween("a0", "a1")` → `"a0V"`
- `generateKeyBetween("a0", "a0V")` → `"a0G"`
- `generateNKeysBetween("a0", "a1", 3)` → `["a0G", "a0V", "a0l"]`
