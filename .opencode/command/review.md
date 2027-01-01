---
description: Run cross-model BWF code review with Claude Opus
agent: reviewer
subagent: true
---

Run a BWF code review following your reviewer instructions.

Target / focus: $ARGUMENTS

If no target is specified above, review the current workspace changes (staged, unstaged, and untracked). If the user passed a commit or branch range (for example `from origin/main`), inspect that diff range.
