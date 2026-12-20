# agy-subagent

> **Fork:** this is [rominzxx/agy-subagent](https://github.com/rominzxx/agy-subagent),
> a fork of [davdittrich/agy-subagent](https://github.com/davdittrich/agy-subagent)
> 0.2.6. It adds tiered model selection (Gemini Helium first for fast work),
> quota pacing from `agy --print /usage`, a low-quota stop, throttle fallback
> through each tier's chain, and the `agy_quota` tool. See
> [Model Routing](#model-routing), [Quota pacing](#quota-pacing) and
> [Tier config](#tier-config).

`agy-subagent` is a Claude Code plugin that runs Google Antigravity (`agy`)
Gemini 4 and Orchestrator models as warm, multi-turn subagents behind one MCP
tool (`agy_run`).

Claude Code's native subagents run Anthropic models only. When you want a
Gemini code review, a large-context read, or a web-grounded `search_web`
lookup, `agy-subagent` bridges MCP stdio to a single lazily spawned
`agy acp --sandbox` process. Reusing `session_id` keeps prompt caches warm
across turns and recovers transparently after a child crash.

## Prerequisites

- **Node.js >= 20**
- **`agy` CLI** on `PATH`, authenticated via Google OAuth (`agy`)

## Installation

Add the marketplace and install the plugin:

```bash
claude plugin marketplace add davdittrich/agy-subagent
claude plugin install agy-subagent@agy-subagent
```

The repository ships a committed CommonJS bundle (`dist/server.cjs`), so
installation needs no `npm install` or local build.

## Quick look

One `agy_run` call with `task_type: "search"` (abridged from a real run on
0.2.5; the `session_id` is shortened and the citation link is cut):

```json
{
  "session_id": "a934fa00-…",
  "model": "gemini-4-hydrogen",
  "thought_level": "medium",
  "response": "The Agent Client Protocol (ACP) is an open JSON-RPC 2.0 standard that connects code editors to AI coding agents ([agentclientprotocol.com](…)).",
  "tool_calls_count": 1,
  "duration_ms": 12943,
  "stop_reason": "end_turn"
}
```

Pass the same `session_id` on the next call to continue the conversation
with the prompt cache still warm.

## Architecture

Three TypeScript modules separate routing rules, subprocess lifecycle,
and MCP stdio framing:

```mermaid
flowchart LR
    CC[Claude Code] <-->|MCP stdio| S["src/server.ts (dist/server.cjs)"]
    S -->|run / shutdown| A["AcpRunner (src/acp.ts)"]
    A <-->|routing rules| R["src/routing.ts"]
    A <-->|ACP NDJSON| AGY["agy acp --sandbox / tests/fake-acp.mjs"]
```

### Request Flow

1. **Lazy spawn & handshake:** On the first `agy_run` call, `AcpRunner` spawns
   one `agy acp --sandbox` child and sends `initialize`. Subsequent turns and
   concurrent sessions share that child until MCP `stdin` closes.
2. **Warm follow-ups & crash recovery:** Passing `session_id` reuses the cached
   session directly. If the child exited earlier, `AcpRunner` spawns a fresh
   child, runs `session/load`, drops replayed history notifications, and
   re-applies `model` and `thought_level`.
3. **Sibling-safe cancellation:** When a caller aborts or `timeout_ms` expires
   while `session/prompt` runs, `AcpRunner` sends `session/cancel` and waits
   for the `cancel_grace_ms` option (default 5 s). If the child stalls while
   sibling turns are still running, `AcpRunner` retires that child so healthy
   siblings finish and new calls spawn a fresh process.
4. **Reply shaping:** Before each `session/prompt`, `appendOutputContract`
   adds the `digest` and `json_schema` contracts to the prompt. When
   `json_schema` is set, `parseJsonReply` and Ajv check the reply, and a
   failure returns `schema_mismatch`.

### Code References

| Component | File | Key Symbols |
| --- | --- | --- |
| Routing & error rules | `src/routing.ts` | `validateRequest`, `resolveModel`, `resolveThoughtLevel`, `appendOutputContract`, `parseJsonReply`, `classifyError` |
| Deep ACP runner | `src/acp.ts` | `AcpRunner`, `ChildConn` |
| MCP stdio adapter | `src/server.ts` | `McpServer`, `StdioServerTransport` |
| Committed bundle | `dist/server.cjs` | Bundled CommonJS entry point |
| Routing skill | `skills/agy-subagent/SKILL.md` | Model routing & capability notice |

## Model Routing

`agy_run` takes a `task_type` (`search`, `review`, or `code`, which is the
default on turn 1), an optional `tier` (`fast`, `standard`, `deep`), an
optional `model` ID or alias, and an optional `thought_level` (`low`,
`medium`, `high`, `xhigh`). Only live `^gemini-` models are ever used, even
from config.

The task type picks a tier; `tier` overrides it. Each tier is a chain of
(model, thought level) pairs, tried in order:

| `task_type` | Tier | Default chain |
| --- | --- | --- |
| `search` | `fast` | helium/high -> hydrogen/high -> helium/medium -> hydrogen/medium |
| `code` | `standard` | neon/high -> helium/xhigh -> hydrogen/xhigh -> neon/medium |
| `review` | `deep` | carbon/high -> neon/xhigh -> neon/high |

The first entry that resolves to a live model runs. If that model is
throttled (`RESOURCE_EXHAUSTED`, HTTP 429), the call waits when agy says the
reset is at most `max_wait_s` (60 s) away and retries once; otherwise it moves
to the next entry in a fresh session. If the throttled attempt had already
made tool calls, the result warns that its changes may be partial. When every
entry is throttled the result is `throttled` with the latest known `reset`.
An entry whose level the live list does not offer for that model (agy lists
ids such as `gemini-4-carbon-high`) is skipped, and so is a model that lacks an
explicit `thought_level`.

Chain entries are patterns. `gemini-*-helium-high` means: model
`gemini-*-helium` at thought level `high`. The first `*-` is an optional
version, so it matches `gemini-helium` and a later `gemini-5-helium`; the
newest version wins. A trailing `-low`, `-medium`, `-high`, `-xhigh` (or
`-max`, read as `xhigh`) is the thought level; an entry without one uses the
task type's default level. If no entry of a tier matches a live model, the
newest non-excluded Gemini model runs at `high` and the result warns.

An explicit `model` pins the model: no tier, no fallback (the low-quota stop
still applies). An explicit `thought_level` overrides every entry's level. A
follow-up call with a `session_id` keeps the model and level of its session;
a throttle there returns `quota_exhausted` with `reset` instead of switching
models.

Model aliases: `helium` (`gemini-helium`), `hydrogen` (`gemini-4-hydrogen`),
`neon` (`gemini-4-neon`), `carbon` (`gemini-4-carbon`), and `orchestrator`
(`gemini-pro-orchestrator-neon` with fallback `gemini-pro-orchestrator`).

A wrong `model` id returns `model_not_found`, and its message lists the live
Gemini ids.

Every result carries `tier`, `tier_requested` (`pinned` for an explicit
model, `session` for a follow-up), `models_tried` (`model@level` per attempt)
and `quota` (the Gemini windows, or null when usage could not be read).

## Quota pacing

Before a call, the server reads `agy --print /usage` (cached for 120 s, 20 s
timeout; concurrent calls share one read, and a failed read is not retried
for 60 s) and looks at the two Gemini windows: weekly and five-hour.
Pace is remaining quota divided by remaining window time, so 1.0 means on
track to use exactly the quota by the reset.

- **Stop:** a Gemini window at or below `stop_pct` (5%) returns `quota_low`
  with `reset` and `window`, and agy is not called.
- **Shift down:** the lowest pace below `down_below` (0.8) runs one tier
  cheaper (`code` runs `fast`).
- **Shift up:** the lowest pace at or above `up_at` (1.5) while a five-hour
  window resets within `up_within_min` (60) minutes runs one tier deeper.

Low pace never refuses work; only `quota_low`, `quota_exhausted` and
`throttled` do. If `/usage` cannot be read, the call runs on the requested
tier with a warning. `no_pacing: true` skips the shift and the stop for one
call.

`agy_quota` (and `/agy-subagent:agy-quota`) shows the windows with pace, the
active stop, the tier each task type would run now, each tier's resolved
chain, and patterns or live models the tiers do not cover.

## Tier config

Defaults live in [`config/tiers.default.json`](config/tiers.default.json).
Override any section in `~/.config/agy-subagent/tiers.json` (or the file named
by the `tiers_file` option / `AGY_SUBAGENT_TIERS_FILE`):

```json
{
  "tiers": {
    "fast": ["gemini-*-helium-high", "gemini-*-hydrogen-high"],
    "standard": ["gemini-*-neon-high", "gemini-*-helium-xhigh"],
    "deep": ["gemini-*-carbon-high", "gemini-*-neon-xhigh"]
  },
  "type_tiers": { "search": "fast", "code": "standard", "review": "deep" },
  "exclude": ["orchestrator", "argon"],
  "pacing": { "stop_pct": 5, "down_below": 0.8, "up_at": 1.5, "up_within_min": 60, "max_wait_s": 60 }
}
```

Objects merge key by key over the defaults (`{"pacing": {"stop_pct": 10}}`
keeps the other pacing keys); lists replace. `tiers` must name exactly
`fast`, `standard` and `deep`. A section with the wrong type falls back to
its default and the result warns; an unreadable file falls back entirely.
The file is read on every new session, so edits apply without a restart. The
server never writes it. The format matches agy-delegate's `tiers.json`, so an
existing one can be copied over.

## Timeouts

`agy_run` sets no timeout of its own; pass `timeout_ms` to cap a turn. A real
review reads many files and can run for a minute or more, so a short cap cuts
it off. On timeout the result carries `error_code: "timeout"`, the usage so
far, and `partial_response` with any text agy had already sent. With tier
fallback, `timeout_ms` bounds the whole call after the quota read: each attempt
gets the time left, and a throttle wait that would overrun returns `timeout`
at once.

## Sessions

Omit `session_id` and agy starts a fresh session with no earlier context. Pass
the `session_id` from an earlier result and the call continues that session:
history and warm prompt caches carry over, and the history grows every turn.
The server keeps sessions in memory until the MCP server exits. To start clean,
omit `session_id`.

## Output Control

- `digest` (boolean): asks for findings with `file:line` references and no file
  echoes.
- `skill` (string): the name of a skill that agy has installed, as
  `plugin:skill` or `skill`. The server appends a short instruction that tells
  agy to read that skill's `SKILL.md` and follow it. agy answers
  `SKILL_NOT_FOUND` when it lacks the skill. `agy plugin list` shows what agy
  has; `agy plugin import claude` copies your Claude Code plugins into agy.
- `json_schema` (object): the server checks the reply against this JSON schema
  and returns the parsed value in `structured_output`. The reply must be bare
  JSON or one fenced `json` block; prose around it fails. A failing reply
  returns the error `schema_mismatch`, and the session stays usable for a
  follow-up. `agy acp` cannot enforce a schema, so the server checks after
  the reply arrives.

## Slash Commands

The plugin ships five commands. Claude Code shows them with the plugin prefix,
for example `/agy-subagent:agy`.

| Command | Action |
| --- | --- |
| `/agy-subagent:agy [--digest] <task>` | Run `agy_run`. No digest unless you pass `--digest`. |
| `/agy-subagent:agy-search [--digest] <question>` | Run a `search` lookup and keep every source URL. No digest unless you pass `--digest`. |
| `/agy-subagent:agy-review [--no-digest] <target>` | Run a `review` with `deny_exec`. Digest on unless you pass `--no-digest`. |
| `/agy-subagent:agy-models` | List live `gemini-` ids from `agy models`. |
| `/agy-subagent:agy-quota` | Show Gemini quota, pace, the tier each task type runs now, and tier coverage (`agy_quota`). |

`/agy-subagent:agy-review` can review by a skill. Name the skill before the
target, for example
`/agy-subagent:agy-review /caveman:caveman-review src/acp.ts`. Claude passes
only the name; agy reads the skill from its own plugin directory. Without a
skill name, the command asks for a critique with `file:line` evidence, and
the `review_skill` option (see Configuration) supplies a default skill if set.

Each of the three task commands accepts both digest flags; the flag that
matches the default changes nothing. The last flag wins.

They also accept `--tier <fast|standard|deep>`, `--model <alias|id>` and
`--effort <low|medium|high|xhigh>`,
for example `/agy-subagent:agy-review --model carbon --effort xhigh src/acp.ts`.
The values go to `agy_run` as `tier`, `model` and `thought_level`. Without a
flag, the routing defaults apply.

### Examples

**Delegate a bounded task** (`/agy-subagent:agy`)

```text
/agy-subagent:agy --digest --model neon List every place that spawns a child process, with file:line and the command it runs.
```

Plain `agy` sends no digest, so `--digest` asks for findings only: file and
line, no echoed code. `--model neon` replaces the default `gemini-4-hydrogen`
for this one call. The task suits a delegate because Gemini reads the whole
tree and Claude's context sees only the short list.

**Look something up** (`/agy-subagent:agy-search`)

```text
/agy-subagent:agy-search --effort high Which Node.js versions ship a stable fetch, and what changed about proxy support in v22?
```

The command runs a `search` turn and returns every source URL as agy wrote it.
It adds none of its own. The question spans two releases, so `--effort high`
raises the thought level from the `search` default of `medium`.

**Review with a skill, a model, and a focused question** (`/agy-subagent:agy-review`)

```text
/agy-subagent:agy-review /mattpocock-skills:code-review --model carbon --effort xhigh src/acp.ts and tests/e2e.test.ts: does a timeout leave the session usable for a follow-up?
```

Four things combine here. The `/mattpocock-skills:code-review` token names a
skill; Claude passes only that name, and agy reads the skill from its own
plugin directory. `--model carbon --effort xhigh` buys the deepest pass for one
hard question, where the default is hydrogen at `high`. The text after the
files narrows the review to one behavior, so agy checks the timeout path
instead of skimming the whole file. Digest stays on, because `agy-review`
digests by default. If agy lacks the skill, it replies `SKILL_NOT_FOUND`;
`agy plugin list` shows which skills it has.

**Review without a skill, and keep the full reasoning** (`/agy-subagent:agy-review`)

```text
/agy-subagent:agy-review --no-digest --model neon src/routing.ts: for each input validateRequest accepts, name one value that could crash it, and write a failing test for it.
```

No skill token means the built-in prompt applies: a critique that asks for
verified bugs and risks with `file:line`. If you set the `review_skill` option
(or `AGY_SUBAGENT_REVIEW_SKILL`), that skill applies here instead.
`--no-digest` lets agy return the test code and its reasoning in full, which a
digest would cut. The request for failing tests turns the review into
something you can run.

**Find the model ids** (`/agy-subagent:agy-models`)

```text
/agy-subagent:agy-models
```

The command runs `agy models` and prints only the ids that start with
`gemini-`. Use one of them as the `--model` value, or pass an alias (`hydrogen`,
`neon`, `carbon`, `orchestrator`). A wrong id returns `model_not_found` along
with the same list.

## Capabilities & Permissions

By default, `agy_run` answers `allow_once` to `session/request_permission`
callbacks (`allow_always` is never selected). The subagent can:

- Read and edit files in the workspace
- Run sandboxed shell commands
- Call external MCP tools configured in `agy`

To reject `execute` permissions (`reject_once`, failing closed to `cancelled`):

- Set the `deny_readonly_exec` option to `on` (or
  `AGY_SUBAGENT_DENY_READONLY_EXEC=1`) to deny `execute` on `search`,
  `review`, and uncached cold-resume calls (`code` stays allowed unless
  `deny_exec: true`).
- Pass `deny_exec: true` per call to deny `execute` on any `task_type`, or
  `deny_exec: false` to override the environment variable.

A turn with a refused request names it in `warnings`, on success and on error.

`deny_exec` only works when agy asks for permission, that is, when agy's
`toolPermission` setting is `request-review` or `strict`. With
`always-proceed`, agy skips every permission request and runs commands
unchecked. The result then carries a `warnings` entry starting with
"deny_exec was not enforced". For hard enforcement, wrap the child with a
read-only sandbox via the `acp_cmd` option. `deny_exec` does not cover edits.

## Configuration

Set each option in Claude Code's plugin settings: open `/config` and find the
`agy-subagent` rows, or edit `pluginConfigs["agy-subagent@agy-subagent"].options`
in your user `settings.json`. A value set there overrides the environment
variable of the same setting. An empty or `inherit` value falls through to the
variable, and then to the default.

| Plugin option | Environment variable | Default | Description |
| --- | --- | --- | --- |
| `acp_cmd` | `AGY_SUBAGENT_ACP_CMD` | `["agy", "acp", "--sandbox"]` | JSON string array overriding the ACP subprocess command. |
| `deny_readonly_exec` | `AGY_SUBAGENT_DENY_READONLY_EXEC` | `inherit` | `on` denies `execute` on non-`code` turns, `off` allows it. The variable takes `1` for on. |
| `cancel_grace_ms` | `AGY_SUBAGENT_CANCEL_GRACE_MS` | `5000` | Grace window in ms after `session/cancel` before retiring `agy`. |
| `review_skill` | `AGY_SUBAGENT_REVIEW_SKILL` | unset | Default `skill` for `review` turns that pass none. |
| `log_file` | `AGY_SUBAGENT_LOG_FILE` | unset | Optional path to append JSONL lifecycle events (never logs prompts). |
| `tiers_file` | `AGY_SUBAGENT_TIERS_FILE` | `~/.config/agy-subagent/tiers.json` | Tier config file (see [Tier config](#tier-config)). |
| — | `AGY_SUBAGENT_USAGE_CMD` | `["agy", "--print", "/usage"]` | JSON string array for the quota command (tests). |
| — | `AGY_SUBAGENT_MODELS_CMD` | `["agy", "models"]` | JSON string array `agy_quota` uses to list models before any session (tests). |

Claude Code hands each option to the server as `AGY_SUBAGENT_CFG_<NAME>`;
`readSetting` in `src/routing.ts` picks that value before the plain variable.
Restart Claude Code after a change, because the server reads its settings at
start.

The `agy acp` child inherits the server's environment except keys that start
with `CLAUDE_PLUGIN_`, so agy does not expand this plugin's directory in other
plugins' hooks.

## Sandbox failures

On Linux, `agy acp --sandbox` can fail to start. Every shell command of the
session then fails with `Command failed to run: connecting to sandbox server:
... connection reset by peer`, yet `agy_run` still returns a normal answer.
One known cause is a top-level mount of type `autofs`, for example a
`/etc/fstab` entry with `x-systemd.automount` at `/media`. agy's own log then
says `sbox: mount /media: operation not permitted`. List such mounts with
`findmnt -t autofs`.

- With the default command, the server starts agy inside a private mount
  namespace that hides each top-level autofs mount with an empty tmpfs.
  `--sandbox` stays on. This needs `bwrap` (bubblewrap) that can create a
  namespace; the server probes it once and otherwise runs agy unwrapped. A
  mount that holds a known session `cwd` or `$HOME` stays visible, because
  hiding it would remove them. A new call whose `cwd` sits under a mount the
  running child hides gets a fresh child.
- A command you set in `acp_cmd` (or `AGY_SUBAGENT_ACP_CMD`) is never
  wrapped. To wrap it yourself, put
  `bwrap --bind / / --dev-bind /dev /dev --proc /proc
  --die-with-parent --tmpfs /media` in front of it, as separate JSON array
  items.
- When a tool call fails, the result carries `tool_errors` (`tool`, `error`,
  `count`), and `warnings` when the error text matches a known cause. Both
  keys are absent when nothing failed.

## Development

```bash
npm install
npm run ci
```

The test suite drives `dist/server.cjs` across the real MCP stdio boundary
against `tests/fake-acp.mjs` via `AGY_SUBAGENT_ACP_CMD`. After editing `src/`,
run `npm run build` (or `npm test`) to keep `dist/server.cjs` current.
