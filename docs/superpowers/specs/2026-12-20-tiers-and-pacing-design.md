# Tiered model selection and quota pacing for agy_run

* **Status:** Approved 2026-12-20
* **Fork:** rominzxx/agy-subagent (from davdittrich/agy-subagent 0.2.6)
* **Replaces:** the tier/pacing work in rominzxx/agy-delegate (`scripts/agy_select.py`), which this switch retires

## Intent

Claude quota is the scarce resource; the agy Gemini quota is the one to spend.
agy-subagent is the better transport (warm ACP sessions, one MCP tool, no shell
wrapper), but it picks one fixed model ladder (Hydrogen → Neon → Carbon) for
every task, has no view of quota, and returns `quota_exhausted` on the first
throttle. The agy-delegate fork solved those problems for a shell bridge. This
change brings the same behaviour into `agy_run` so the user can switch fully:

- the task type picks a **tier**, each tier a fallback chain of models, with
  Helium (successor to Hydrogen) heading the fast tier;
- **pacing** reads live quota from `agy --print /usage` and shifts the tier down
  when Gemini quota is being spent too fast, up when there is surplus near a
  reset, and **stops** at 5% remaining or less;
- a **throttled** model walks to the next model in the chain instead of failing.

## Goals

- Same tier semantics and config format as the agy-delegate fork, so the user's
  existing `tiers.json` keeps working.
- Default chains: fast = helium-high → hydrogen-high → helium-medium →
  hydrogen-medium; standard = neon-high → helium-xhigh → hydrogen-xhigh →
  neon-medium; deep = carbon-high → neon-xhigh → neon-high.
- Task types: `search` → fast, `code` → standard, `review` → deep.
- Quota visibility for Claude: an `agy_quota` tool and `/agy-quota` command
  (replaces `agy-bridge --quota` and `--check-models`).
- Results say which tier ran, which models were tried, and the quota windows.

## Non-goals

- No `analysis` / `implement` task types (agy-subagent has three; they stay).
- No change to upstream's sandbox, permission, session, digest, skill or
  json_schema behaviour.
- No on-disk caches; the server is long-lived, so caches live in memory.
- The server never writes the user's config file.

## Anti-goals (failure even if it "works")

- Routing to any non-Gemini model, ever (including via config or last resort).
- A low pace that blocks delegation: pace only shifts tiers; only the 5% stop,
  an exhausted pool, or a fully throttled chain refuses a call.
- Silently swapping a follow-up turn's model mid-conversation.

## Approaches considered

1. **Port the selector to TypeScript inside the server (chosen).** One language,
   one process, testable with the existing `tsx --test` suite, no Python
   dependency.
2. Call `agy_select.py` as a subprocess from the server. Reuses tested code, but
   adds Python as a runtime dependency and a second process per call, and keeps
   two codebases alive after the switch. Rejected.
3. Keep agy-bridge installed only for quota checks. Rejected by the user (full
   switch).

## Design

### Model ids over ACP

`agy acp` lists both base ids (`gemini-helium`, `gemini-4-neon`) and suffixed ids
(`gemini-helium-high`). Reasoning depth is a separate session option
(`thought_level`); a suffixed id still reported `thought_level: medium` in a live
test, so a suffix is not a reliable level. Therefore a tier entry resolves to a
**(base model, thought level)** pair.

### Tier entry syntax (compatible with agy-delegate's tiers.json)

- An entry such as `gemini-*-helium-high` is split into a trailing level
  (`low|medium|high|xhigh`; `max` maps to `xhigh`, the highest ACP level) and a
  base pattern `gemini-*-helium`.
- In the base pattern, the first `*-` is an optional version segment
  (`gemini-*-helium` matches `gemini-helium` and `gemini-5-helium`); any further
  `*` matches a version number. Matching is a full match against the live
  **base** ids, newest version wins (versioned beats unversioned).
- An entry without a level suffix uses the task type's default level
  (upstream's `DEFAULT_THOUGHT`).
- Duplicate (model, level) pairs are dropped; patterns that resolve to nothing
  are reported as dead.
- `exclude` substrings (default `orchestrator`, `argon`) remove models from the
  pool. Only ids starting `gemini-` are ever in the pool.
- Last resort when a whole chain is dead: the newest non-excluded Gemini base
  id at `high`, with a warning naming the dead patterns.

### Config

- Defaults ship in `config/tiers.default.json` (bundled into the server at build
  time so `dist/server.cjs` stays self-contained).
- User file: `~/.config/agy-subagent/tiers.json`, overridable with the plugin
  option `tiers_file` / env `AGY_SUBAGENT_TIERS_FILE`. Missing file: defaults,
  silently. Malformed file or wrongly typed section: defaults for that section,
  plus a warning in the result. Sections and validation as in agy-delegate:
  `tiers` (exactly fast/standard/deep, string lists), `type_tiers`, `exclude`,
  `pacing` (`stop_pct`, `down_below`, `up_at`, `up_within_min`, `max_wait_s`).
  Unknown `type_tiers` keys (e.g. `analysis`) are ignored.
- Read on every new session (cheap; edits apply without a restart).

### Pacing

- Usage source: `agy --print /usage`, rows `pool<TAB>label<TAB>NN%<TAB>ISO`.
  Only pool `Gemini Models`, labels `Weekly Limit Remaining` (7 d window) and
  `Five Hour Limit Remaining` (5 h). Command overridable by
  `AGY_SUBAGENT_USAGE_CMD` (JSON array) for tests. Bounded by a 20 s timeout;
  cached in memory for 120 s.
- Pace per window = remaining fraction ÷ fraction of window time left.
- Stop: any live Gemini window at or below `stop_pct` (5) → error `quota_low`
  with `reset` (latest reset among breaching windows) and `window`, no agy call.
- Shift down one tier when the lowest pace < `down_below` (0.8); shift up one
  when lowest pace ≥ `up_at` (1.5) and a five-hour window resets within
  `up_within_min` (60) minutes. Clamped to fast…deep.
- Usage unavailable: run unpaced on the requested tier, add a warning.
- `no_pacing: true` skips shifting and the stop (a throttle still re-checks the
  pool).

### agy_run changes

New optional inputs: `tier` (`fast|standard|deep`, overrides the task type's
tier), `no_pacing` (boolean).

Turn 1 (no `session_id`):

1. Load config, read usage (cached), decide tier (or pinned when `model` is
   given: no tiers, no fallback, but the stop still applies unless
   `no_pacing`). `tier` with `model` is ignored with a warning.
2. Resolve the chain against the live list. An explicit `thought_level`
   overrides every entry's level.
3. For each chain entry: create the session, apply (model, level), prompt.
   On a throttle (`quota_exhausted` classification, i.e. RESOURCE_EXHAUSTED /
   HTTP 429 / quota exceeded): parse the reset delay from the message
   ("reset after 2m", "1h30m", "45s"…); if it is ≤ `max_wait_s` (60), wait and
   retry the same entry once; otherwise re-read usage bypassing the cache — an
   exhausted pool or a breached stop returns `quota_exhausted` / `quota_low`
   with the reset; else move to the next entry in a **fresh session** (the
   failed turn may sit in the old session's history).
4. Chain exhausted by throttles → error `throttled` with the latest known reset.

Follow-ups (`session_id`): keep the session's model and level (upstream
behaviour). Apply the stop check first unless `no_pacing`. A throttle returns
`quota_exhausted` with the reset; no model swap.

Success results gain `tier`, `tier_requested` (`pinned` for an explicit model,
`session` for follow-ups), `models_tried` (`model@level` strings), and `quota`
(`[{window, remaining_pct, reset, pace}]`, or null). Error results gain the same
where known plus `reset` and `window` for quota errors. New error codes:
`quota_low`, `throttled`, with hints telling Claude to stop, report the reset,
and ask before doing the work natively.

### agy_quota tool and /agy-quota

No inputs. Returns the Gemini windows with pace, the tier each task type would
run right now (after pacing), each tier's resolved chain, `uncovered` live
Gemini base ids no tier reaches, and `dead_patterns` per tier. Live models come
from the running ACP child's last list, else a short-lived `agy acp` handshake.
`/agy-quota` calls it and summarizes (lowest pace governs; pace < 1 means keep
delegating with the fast tier, not stop).

### Docs

README sections for tiers, pacing, config and the new tool; the routing skill
and three task commands updated (`--tier` flag added to the commands); a fork
note in the README. Version 0.3.0.

## Testing

- Unit tests (`tests/tiers.test.ts`), ported from agy-delegate's
  `test_agy_select.py`: entry parsing, version-optional matching, newest wins,
  dedupe, dead patterns, last resort, usage parsing, pace, stop, shifts and
  clamps, config merge/validation, reset-delay parsing.
- E2E with `tests/fake-acp.mjs` extended: configurable model list (base ids incl.
  `gemini-helium`), per-model throttle injection with a reset message, and a
  fake usage command via `AGY_SUBAGENT_USAGE_CMD`. Cases: tier per task type,
  Helium at the head of fast, throttle fallback to a fresh session, short-wait
  retry, chain exhausted → `throttled`, stop → `quota_low` with no prompt sent,
  pinned model + stop, `no_pacing`, follow-up keeps model, `agy_quota` output.
- Existing upstream tests keep passing; where they assert the old fixed ladder,
  they are updated to the tier behaviour and the change is noted.
- Live check against real agy before release.

## Left to the builder

- Module layout (suggested: new `src/tiers.ts` for pure logic, wiring in
  `src/acp.ts` and `src/server.ts`).
- How the default config is embedded at build time (import of JSON via esbuild
  is fine).
- Exact wording of warnings and hints.

## After this ships (user-side switch)

- Copy `~/.config/agy-delegate/tiers.json` to `~/.config/agy-subagent/tiers.json`.
- Install the fork as the user's agy-subagent plugin; uninstall agy-delegate and
  its `agy-bridge` wrapper.
- Rewrite the agy section of the user's global CLAUDE.md for `agy_run` /
  `agy_quota`.
