---
name: agy-subagent
description: Route independent Gemini code reviews, large-context reads, or web-grounded lookups to agy_run.
---

# agy-subagent Routing

Use `agy_run` for Gemini 4 or Orchestrator subagents via `agy acp --sandbox`:

- `task_type: "search"` — web-grounded lookups (fast tier: Helium/Hydrogen).
- `task_type: "code"` — implementation or large-context work (standard tier:
  Neon high, then Helium/Hydrogen xhigh).
- `task_type: "review"` — second-opinion code reviews (deep tier: Carbon, then
  Neon).
- `tier: "fast" | "standard" | "deep"` overrides the task type's tier. Pacing
  may shift it a tier by live quota; that is expected. Prefer `fast` for
  mechanical work.

## Quota

- Before a fan-out of more than 3 `agy_run` calls, call `agy_quota`. Low pace
  means use `tier: "fast"`, not stop delegating.
- `quota_low`, `quota_exhausted` or `throttled`: stop delegating, tell the user
  the `reset` time, and ask before doing the work natively.
- `no_pacing: true` skips pacing and the stop for one call; use it only when
  the user asks.

Prefer native `Read`, `Grep`, or `WebSearch` for small local lookups.

## Multi-Turn & Capabilities

- Omit `session_id` for an independent task: agy starts with a fresh context.
  Pass it only to continue the same task: history and warm prompt caches carry
  over, and the history grows every turn.
- `agy_run` can edit workspace files, run sandboxed shell commands, and call
  external MCP tools.
- Pass `deny_exec: true` (or set `AGY_SUBAGENT_DENY_READONLY_EXEC=1`) to reject
  `execute` permissions. This holds only when agy asks (`toolPermission` is
  `request-review` or `strict`). With `always-proceed`, agy never asks and the
  result carries a "deny_exec was not enforced" warning. `deny_exec` does not
  cover edits.
- Pass `digest: true` for findings with `file:line` and no file echoes.
- Pass `skill: "plugin:skill"` to have agy follow one of its own skills.
- Pass `json_schema` to get a validated `structured_output`; a mismatch returns
  `schema_mismatch` and keeps the session.
- A wrong `model` id returns `model_not_found` with the live ids.
