# Tiered Model Selection and Quota Pacing Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `agy_run` picks a (model, thought level) from a tier chain chosen by task type and paced by live Gemini quota, falls back on throttles, and stops at 5% remaining; `agy_quota` reports it all.

**Architecture:** Pure logic (config, pattern matching, usage parsing, pacing) in `src/tiers.ts`; side effects (spawning `agy --print /usage`, reading the config file, 120 s cache) in `src/quota.ts`; orchestration in `src/tiered.ts`, which wraps the unchanged-in-spirit `AcpRunner.run` and calls it once per chain attempt. `AcpRunner.run` gains one hook (`selectModel`) so the first attempt can resolve the chain against the live ACP model list it already fetches on `session/new`.

**Tech Stack:** TypeScript, Node ≥ 20, `@modelcontextprotocol/sdk`, zod, esbuild bundle to `dist/server.cjs`, tests with `tsx --test` (node:test + assert/strict).

**Spec:** `docs/superpowers/specs/2026-12-20-tiers-and-pacing-design.md`

## Global Constraints

- Only ids starting `gemini-` ever reach `session/set_config_option` for `model`, including from config and last resort.
- Default chains (verbatim): fast `["gemini-*-helium-high", "gemini-*-hydrogen-high", "gemini-*-helium-medium", "gemini-*-hydrogen-medium"]`; standard `["gemini-*-neon-high", "gemini-*-helium-xhigh", "gemini-*-hydrogen-xhigh", "gemini-*-neon-medium"]`; deep `["gemini-*-carbon-high", "gemini-*-neon-xhigh", "gemini-*-neon-high"]`.
- `type_tiers` default: `search`→fast, `code`→standard, `review`→deep (keep `analysis`/`implement` keys in the file for compatibility; they are unused).
- `exclude` default `["orchestrator", "argon"]`; `pacing` default `{"stop_pct": 5, "down_below": 0.8, "up_at": 1.5, "up_within_min": 60, "max_wait_s": 60}`.
- Level suffixes: `low|medium|high|xhigh`; `max` maps to `xhigh`.
- Usage: pool `Gemini Models`; labels `Weekly Limit Remaining` (7 days) and `Five Hour Limit Remaining` (5 hours); 20 s spawn timeout; 120 s in-memory cache.
- Config path `~/.config/agy-subagent/tiers.json`, override env `AGY_SUBAGENT_TIERS_FILE` / plugin option `tiers_file` (env `AGY_SUBAGENT_CFG_TIERS_FILE`, read via existing `readSetting("TIERS_FILE")`). Usage command override env `AGY_SUBAGENT_USAGE_CMD` (JSON string array), read via `readSetting("USAGE_CMD")`.
- The server never writes the config file. No on-disk caches.
- New error codes `quota_low`, `throttled`; hints must say: stop, report the reset, ask the user before doing the work natively.
- Version 0.3.0 in `package.json` and `.claude-plugin/plugin.json`.
- `dist/server.cjs` is committed and must be rebuilt (`npm run build`) in every task that changes `src/`.

## Review Focus

1. **Real agy throttle wording** — `RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2m` must classify as a throttle with 120 s; upstream's regex alone misses "exhausted your capacity". Test in Task 1 (`parseResetDelaySeconds`) and Task 4 (fake throttle uses this exact text).
2. **Usage command missing or hanging** (no `agy` on PATH in CI, or a hung `/usage`) — the run proceeds unpaced with a warning within ~20 s, never an error. Test in Task 2.
3. **User's old tiers.json with `max` levels or unknown type keys** — parses, `max`→`xhigh`, extra keys ignored, no warning. Test in Task 1.
4. **Throttle on a follow-up turn** — returns `quota_exhausted` with `reset`, never switches the session's model. Test in Task 4.
5. **Abort/timeout during a short throttle wait** — the wait honours the caller's abort signal and returns `cancelled`/`timeout` instead of sleeping on. Test in Task 4.

---

### Task 1: Pure tier, pacing and config logic

**Files:**
- Create: `config/tiers.default.json` (the Global Constraints defaults, including `analysis`/`implement` in `type_tiers`)
- Create: `src/tiers.ts`
- Test: `tests/tiers.test.ts`
- Modify: `package.json` (`test` script: add `tests/tiers.test.ts` first in the list)

**Interfaces:**
- Produces (all exported from `src/tiers.ts`):
  - `type Tier = "fast" | "standard" | "deep"`; `const TIER_ORDER: readonly Tier[]`
  - `type Level = "low" | "medium" | "high" | "xhigh"`
  - `interface Pacing { stop_pct: number; down_below: number; up_at: number; up_within_min: number; max_wait_s: number }`
  - `interface TiersConfig { tiers: Record<Tier, string[]>; type_tiers: Record<string, Tier>; exclude: string[]; pacing: Pacing }`
  - `interface ChainEntry { model: string; level: Level | null }` (null = task default level)
  - `interface Window { pool: string; kind: "weekly" | "five_hour"; remainingPct: number; reset: Date }`
  - `interface StopInfo { reset: string; window: "weekly" | "five_hour" }` (reset as ISO `YYYY-MM-DDTHH:MM:SSZ`)
  - `interface Decision { tier: Tier; tierRequested: Tier; shift: number; stop: StopInfo | null }`
  - `interface QuotaRow { window: "weekly" | "five_hour"; remaining_pct: number; reset: string; pace: number | null }`
  - `loadConfig(userText: string | null, source?: string): { config: TiersConfig; warnings: string[] }`
  - `parseEntry(entry: string): { base: string; level: Level | null }`
  - `baseIds(live: readonly string[]): string[]` — `gemini-` ids not ending in `-(low|medium|high|xhigh|max)`
  - `resolvePattern(base: string, ids: readonly string[]): string | null`
  - `resolveChain(patterns: readonly string[], live: readonly string[], exclude: readonly string[]): { chain: ChainEntry[]; dead: string[] }`
  - `lastResort(live: readonly string[], exclude: readonly string[]): ChainEntry | null` (newest non-excluded base id, level `"high"`)
  - `parseUsage(text: string): Window[]`
  - `pace(w: Window, now: Date): number` (Infinity once reset passed)
  - `stopCheck(windows: readonly Window[], now: Date, stopPct: number): StopInfo | null`
  - `decideTier(requested: Tier, windows: readonly Window[], now: Date, pacing: Pacing): Decision`
  - `parseResetDelaySeconds(message: string): number | null`
  - `isThrottle(message: string): boolean`
  - `quotaRows(windows: readonly Window[], now: Date): QuotaRow[]`
  - `checkModels(live: readonly string[], config: TiersConfig): { uncovered: string[]; dead_patterns: Partial<Record<Tier, string[]>> }`

- [ ] **Step 1: Write the failing tests** in `tests/tiers.test.ts` (node:test, assert/strict). Fixture `LIVE` = the real 1.6.1 ACP list: `["gemini-4-neon","gemini-4-carbon","gemini-helium","gemini-4-hydrogen","gemini-pro-orchestrator-neon","gemini-pro-orchestrator","gemini-4-neon-high","gemini-4-neon-xhigh","gemini-4-neon-medium","gemini-4-neon-low","gemini-4-carbon-medium","gemini-4-carbon-high","gemini-4-carbon-low","gemini-helium-high","gemini-helium-xhigh","gemini-helium-medium","gemini-helium-low","gemini-4-hydrogen-high","gemini-4-hydrogen-xhigh","gemini-4-hydrogen-medium","gemini-4-hydrogen-low","claude-opus-5-5-high"]`. `NOW = new Date("2026-11-26T12:00:00Z")`.
  - `parseEntry("gemini-*-helium-high")` → `{base:"gemini-*-helium", level:"high"}`; `"gemini-*-neon-max"` → level `"xhigh"`; `"gemini-helium"` → level `null`.
  - `baseIds(LIVE)` equals `["gemini-4-neon","gemini-4-carbon","gemini-helium","gemini-4-hydrogen","gemini-pro-orchestrator-neon","gemini-pro-orchestrator"]`.
  - `resolvePattern("gemini-*-helium", ["gemini-helium"])` → `"gemini-helium"`; with `["gemini-helium","gemini-5-helium"]` → `"gemini-5-helium"`; `["gemini-4-neon","gemini-4.5-neon"]` for `gemini-*-neon` → `"gemini-4.5-neon"`; `gemini-*-helium` vs `["gemini-pro-helium","gemini-heliumx"]` → null; literal `"gemini-helium"` matches itself.
  - `resolveChain(defaults.fast, LIVE, ["orchestrator","argon"])` → chain `[{model:"gemini-helium",level:"high"},{model:"gemini-4-hydrogen",level:"high"},{model:"gemini-helium",level:"medium"},{model:"gemini-4-hydrogen",level:"medium"}]`, dead `[]`; standard → `[neon/high, helium/xhigh, hydrogen/xhigh, neon/medium]`; deep → `[carbon/high, neon/xhigh, neon/high]`.
  - Dedupe: `["gemini-*-neon-high","gemini-4-neon-high"]` → one entry `{model:"gemini-4-neon",level:"high"}`. Dead: carbon removed from live → dead `["gemini-*-carbon-high"]`.
  - `lastResort(["gemini-5-orchestrator","gemini-5-argon","gemini-5-boron","claude-x"], ["orchestrator","argon"])` → `{model:"gemini-5-boron",level:"high"}`; `lastResort(["claude-x"],[])` → null.
  - `parseUsage` of the four real rows (Gemini weekly 93% `2026-12-03T07:00:00Z`, Gemini five-hour 80% `2026-11-26T14:30:00Z`, two `Claude and GPT models` rows) returns 4 windows; garbage lines skipped.
  - `decideTier`: any Gemini window ≤5% → `stop` set with the **latest** breaching reset and `tier` = requested; Claude-pool windows ignored; lowest pace < 0.8 → shift −1 (standard→fast); pace ≥1.5 with five-hour reset within 60 min → +1; clamps at deep and fast; windows whose reset is past are ignored.
  - `parseResetDelaySeconds("RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2m")` → 120; `"reset after 1h30m"` → 5400; `"reset after 1.5s"` → 2; `"reset after 250ms"` → 1; no "reset after" → null.
  - `isThrottle` true for that message, `"RESOURCE_EXHAUSTED: HTTP 429"`, `"429 Too Many Requests"`; false for `"error at line 429"`.
  - `loadConfig(null)` equals the default JSON, warnings `[]`; partial `{"pacing":{"stop_pct":10}}` merges (other pacing keys kept); `{"pacing":5}` → default pacing + 1 warning; `"not json"` → defaults + 1 warning; the user's old agy-delegate file (default fast chain plus `"gemini-*-hydrogen-low"` and `"gemini-*-neon-max"`, `type_tiers` with `analysis`) → no warnings, and `resolveChain` gives `{model:"gemini-4-neon",level:"xhigh"}` for the `max` entry.
  - `checkModels(LIVE, defaults)` → `dead_patterns` `{}`, `uncovered` contains no orchestrator id and no `claude-` id.

- [ ] **Step 2: Run to verify failure**
  Run: `npx tsx --test tests/tiers.test.ts`
  Expected: FAIL (cannot find module `../src/tiers.js`).

- [ ] **Step 3: Implement `src/tiers.ts`** with the Interfaces above. Port semantics from `~/Projects/agy-delegate/scripts/agy_select.py` (`_pattern_rx`, `resolve_chain`, `stop_window`, `decide_tier`, `load_config` section checks, `_dur`, `_THROTTLE_RX`). Pattern regex: escape the base, replace the first `*-` with `(?:(VERSION)-)?`, any other `*` with `VERSION`, `VERSION = [0-9]+(?:\.[0-9]+)*`; version sort key: tuple of ints, unversioned = empty tuple (sorts lowest). Default config imported from `../config/tiers.default.json` with `with { type: "json" }` (same pattern as `server.ts` importing `package.json`), deep-cloned per call.

- [ ] **Step 4: Run to verify pass**
  Run: `npx tsx --test tests/tiers.test.ts && npm run typecheck`
  Expected: all pass, no type errors.

- [ ] **Step 5: Commit**
  `git add config/tiers.default.json src/tiers.ts tests/tiers.test.ts package.json && git commit -m "feat(tiers): tier chains, pacing and config logic"`

### Task 2: Usage reader and config file reader

**Files:**
- Create: `src/quota.ts`
- Create: `tests/fake-usage.mjs` (prints `process.env.FAKE_USAGE_FILE` contents; if `FAKE_USAGE_HANG=1` sleeps 60 s; if `FAKE_USAGE_EXIT` set exits with it)
- Test: `tests/quota.test.ts`; add to `package.json` `test` script

**Interfaces:**
- Consumes: `parseUsage`, `Window`, `loadConfig`, `TiersConfig` (Task 1); `readSetting` (`src/routing.ts`).
- Produces:
  - `class UsageReader { constructor(opts?: { cmd?: string[]; timeoutMs?: number; ttlMs?: number; now?: () => number }); read(fresh?: boolean): Promise<{ windows: Window[] } | { windows: null; warning: string }> }` — default cmd from `readSetting("USAGE_CMD")` (JSON array) else `["agy","--print","/usage"]`; timeout 20000; ttl 120000; caches only successful reads with at least one `Gemini Models` row.
  - `readTiersConfig(): { config: TiersConfig; warnings: string[]; path: string }` — path from `readSetting("TIERS_FILE")` else `~/.config/agy-subagent/tiers.json`; missing file → `loadConfig(null)`.

- [ ] **Step 1: Write the failing tests**: reader with cmd `[process.execPath, "tests/fake-usage.mjs"]` and a temp usage file returns 4 windows; a second `read()` within ttl does not re-spawn (count spawns via a temp counter file the fake appends to); `read(true)` re-spawns; `FAKE_USAGE_HANG=1` with `timeoutMs: 500` returns `{windows:null, warning}` in < 2 s; cmd `["/nonexistent/agy"]` returns a warning, not a throw; a file with no Gemini rows returns a warning. `readTiersConfig` with `AGY_SUBAGENT_TIERS_FILE` pointing at a missing path → defaults, no warnings; at a file containing `{"exclude":["neon"]}` → `config.exclude` is `["neon"]`.
- [ ] **Step 2: Run** `npx tsx --test tests/quota.test.ts` — Expected: FAIL (module missing).
- [ ] **Step 3: Implement `src/quota.ts`** (`child_process.spawn`, collect stdout, kill with SIGKILL on timeout; agy ignores SIGTERM).
- [ ] **Step 4: Run** `npx tsx --test tests/quota.test.ts && npm run typecheck` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(quota): cached /usage reader and tiers config file`

### Task 3: AcpRunner hook, Helium alias, result fields, error codes

**Files:**
- Modify: `src/routing.ts` — `ErrorCode` adds `"quota_low" | "throttled"`; `ERROR_HINTS` for both plus reworded `quota_exhausted` hint (stop, report `reset`, ask before doing the work natively); `ALIAS_MAP` adds `helium: ["gemini-helium"]`; `model_not_found` hint lists `helium`; `AgyRunSuccess` and `AgyRunError` gain optional `tier?: string; tier_requested?: string; models_tried?: string[]; quota?: QuotaRow[] | null; reset?: string; window?: string`.
- Modify: `src/acp.ts` — `run()` opts gain `selectModel?: (liveModels: readonly string[]) => { ok: true; model: string; thoughtLevel: Level | null } | { ok: false; error_code: ErrorCode; message: string }`, used **only on turn 1** in place of `resolveModel` when given; a non-null `thoughtLevel` it returns is applied as the requested thought level. Add getter `get lastLiveModels(): readonly string[]` (updated wherever `conn.liveModels` is set).
- Test: `tests/routing.test.ts` (alias), `tests/e2e.test.ts` is untouched here.

**Interfaces:**
- Consumes: `Level`, `QuotaRow` (Task 1).
- Produces: `AcpRunner.run(raw, { signal, onProgress, selectModel })`; `AcpRunner.lastLiveModels`; the new optional result fields and error codes.

- [ ] **Step 1: Failing tests** in `tests/routing.test.ts`: `resolveModel({requestedModel:"helium", liveModels:["gemini-helium"], currentModel:null})` → `gemini-helium`; `ERROR_HINTS.quota_low` and `.throttled` match `/reset/` and `/ask/`.
- [ ] **Step 2: Run** `npx tsx --test tests/routing.test.ts` — FAIL.
- [ ] **Step 3: Implement** the routing and acp changes above.
- [ ] **Step 4: Run** `npm run ci` — Expected: whole existing suite passes (hook unused so far).
- [ ] **Step 5: Commit** `feat(acp): selectModel hook, helium alias, quota error codes` (include rebuilt `dist/server.cjs`).

### Task 4: Tiered orchestration wired into agy_run

**Files:**
- Create: `src/tiered.ts`
- Modify: `src/server.ts` — `agy_run` input schema adds `tier` (string, `fast | standard | deep`) and `no_pacing` (boolean); handler calls `runTiered(runner, args, opts)` instead of `runner.run`; description mentions tiers/pacing.
- Modify: `tests/fake-acp.mjs` — `FAKE_ACP_MODELS` (comma list replacing `DEFAULT_MODELS`), `FAKE_ACP_THROTTLE_MODELS` (comma list of models whose prompt fails with `{code:-32000, message: process.env.FAKE_ACP_THROTTLE_MSG}`), `FAKE_ACP_THROTTLE_ONCE=1` (each listed model throttles only its first prompt), `FAKE_ACP_MODEL_LOG` (append `model@thought_level` per prompt).
- Create: `tests/tiered.e2e.test.ts` (reuse the `withMcpClient` pattern from `tests/e2e.test.ts`; always set `AGY_SUBAGENT_TIERS_FILE` to a missing path and `AGY_SUBAGENT_USAGE_CMD` to the fake usage script); add to `package.json`.
- Modify: `tests/e2e.test.ts` — set `AGY_SUBAGENT_TIERS_FILE` (missing path) and `AGY_SUBAGENT_USAGE_CMD` (fake, healthy) in `withMcpClient`; update assertions that expect the old default (`gemini-4-hydrogen` for code/search, hydrogen/high for review) to the tier result on the fake list, noting each change in a comment.

**Interfaces:**
- Consumes: Task 1 (`decideTier`, `resolveChain`, `lastResort`, `stopCheck`, `quotaRows`, `isThrottle`, `parseResetDelaySeconds`, `TIER_ORDER`), Task 2 (`UsageReader`, `readTiersConfig`), Task 3 (`run` with `selectModel`, new fields/codes).
- Produces: `runTiered(runner: AcpRunner, raw: unknown, opts: { signal?: AbortSignal; onProgress?: (i: ProgressInfo) => void }, deps?: { usage?: UsageReader; now?: () => Date; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }): Promise<AcpRunResult>`; module-level shared `UsageReader` instance exported as `sharedUsage`.

Behaviour (from the spec; the implementer writes it):
- Validate `tier` ∈ TIER_ORDER and `no_pacing` boolean → else `invalid_request`. Strip both before calling `runner.run`.
- **Follow-up** (`session_id` set): unless `no_pacing`, read usage; `stopCheck` breach → `quota_low` (no agy call). Call `runner.run` once; if the error is `quota_exhausted` (or `isThrottle(message)`), add `reset` (now + parsed delay, ISO) when parseable. Result fields: `tier: "session"`, `tier_requested: "session"`, `models_tried: [model@level]`, `quota`.
- **Pinned** (`model` set, no session): same stop rule as follow-up, one `runner.run`, `tier`/`tier_requested` = `"pinned"`; `tier` given → warning `"tier ignored because model pins a model"`.
- **Tiered turn 1:** config + usage (unless `no_pacing`; unavailable → warning, unpaced); requested tier = `tier` arg or `type_tiers[task_type ?? "code"]`; `decideTier` (skip when unpaced); stop → `quota_low` with `reset`/`window`. Attempt 1 passes `selectModel` that resolves the chain from `liveModels` (`resolveChain`, else `lastResort` + warning naming dead patterns; empty → `model_not_found`), stores the chain, returns entry 0; explicit `thought_level` overrides entry levels. Later attempts pass `model`/`thought_level` explicitly with no `session_id` (fresh session each).
- **Throttle handling per attempt:** delay = `parseResetDelaySeconds(message)`; if `delay !== null && delay <= max_wait_s` and this entry has not waited yet → sleep `delay` s (abortable) and retry the same entry; otherwise `usage.read(true)`: a stop breach → `quota_exhausted` with `reset`/`window`; else next entry. Chain exhausted → `throttled` with the latest known reset. Any non-throttle error returns immediately.
- Every result (success or error) carries `tier`, `tier_requested`, `models_tried`, `quota` (`quotaRows` or null) and appends tier warnings to `warnings`.

- [ ] **Step 1: Write failing e2e tests** in `tests/tiered.e2e.test.ts`, fake models `gemini-helium,gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-pro-orchestrator-neon,claude-sonnet-5.5`, healthy usage (both Gemini windows 90%/80% far from reset) unless stated:
  - `task_type:"search"` → `model:"gemini-helium"`, `thought_level:"high"`, `tier:"fast"`; default (code) → `gemini-4-neon`/`high`, `tier:"standard"`; review → `gemini-4-carbon`/`high`, `tier:"deep"`.
  - `tier:"fast"` with `task_type:"review"` → `tier:"fast"`, `tier_requested:"fast"`.
  - Low pace (weekly 10% with 6 days left) on code → `tier:"fast"`, `tier_requested:"standard"`.
  - Weekly 4% → `isError`, `error_code:"quota_low"`, `reset` = that window's reset, and `FAKE_ACP_MODEL_LOG` empty.
  - `no_pacing:true` with weekly 4% → succeeds on the standard chain head.
  - Throttle `gemini-4-neon` with message `"RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2m"` → success on `gemini-helium`/`xhigh`, `models_tried` `["gemini-4-neon@high","gemini-helium@xhigh"]`, and the two prompts ran in different `session_id`s (model log + returned id ≠ first).
  - Same with `"... reset after 0s"` and `FAKE_ACP_THROTTLE_ONCE=1` → success on `gemini-4-neon` after one retry, `models_tried` `["gemini-4-neon@high","gemini-4-neon@high"]`.
  - All standard models throttled (2m) → `error_code:"throttled"` with `reset`.
  - Follow-up on a session whose model is then throttled → `error_code:"quota_exhausted"`, `reset` present, model log shows the same model (no swap).
  - Pinned `model:"helium"` → `gemini-helium`, `tier:"pinned"`; pinned with weekly 4% → `quota_low`.
  - Usage cmd `["/nonexistent"]` → success with a warning containing `usage`.
  - Abort: throttle `gemini-4-neon` with `"reset after 30s"` and `timeout_ms: 1000` → returns `timeout` (or `cancelled`) in < 5 s.
- [ ] **Step 2: Run** `npm test` — Expected: new tests FAIL.
- [ ] **Step 3: Implement** `src/tiered.ts`, the fake-acp knobs, the server wiring; update `tests/e2e.test.ts` env and old-ladder assertions.
- [ ] **Step 4: Run** `npm run ci` — Expected: all suites PASS.
- [ ] **Step 5: Commit** `feat(tiered): tier selection, pacing and throttle fallback for agy_run` (include `dist/server.cjs`).

### Task 5: agy_quota tool and /agy-quota command

**Files:**
- Modify: `src/server.ts` — register `agy_quota` (no inputs).
- Create: `src/quota-report.ts` exporting `quotaReport(deps: { usage: UsageReader; liveModels: readonly string[]; now?: () => Date }): Promise<QuotaReport>` where `QuotaReport = { quota: QuotaRow[] | null; warnings: string[]; tiers_now: Record<"search"|"code"|"review", Tier>; chains: Record<Tier, string[]>; uncovered: string[]; dead_patterns: Partial<Record<Tier,string[]>>; models_source: "acp" | "agy models" | "none" }` (`chains` as `model@level`).
- Live models: `runner.lastLiveModels` if non-empty (`"acp"`), else run `agy models` (20 s bound), take column 1, keep `gemini-` ids, strip `-(low|medium|high|xhigh|max)` suffixes, dedupe (`"agy models"`); failure → `"none"` plus a warning.
- Create: `commands/agy-quota.md` — calls `agy_quota`; reports each window's remaining %, reset and pace; "the lowest pace governs; pace < 1 means keep delegating on the fast tier, not stop; only `quota_low`, `quota_exhausted`, `throttled` pause delegation"; then the tier per task type and any dead patterns/uncovered models.
- Test: `tests/tiered.e2e.test.ts` (add cases).

- [ ] **Step 1: Failing tests:** `agy_quota` before any run with `AGY_SUBAGENT_MODELS_CMD`-free env falls back to `agy models` — make that testable by honouring `readSetting("MODELS_CMD")` (JSON array) for the models command and pointing it at a fake script printing `gemini-helium-high\tGemini Helium (High)\ngemini-4-neon-high\tGemini Neon (High)`; expect `models_source:"agy models"`, `chains.fast[0]` = `"gemini-helium@high"`. After one `agy_run`, `models_source:"acp"`. Low pace → `tiers_now.code` = `"fast"`. Healthy → `dead_patterns` `{}` on the full fake list.
- [ ] **Step 2: Run** `npm test` — FAIL.
- [ ] **Step 3: Implement** `src/quota-report.ts`, tool registration, command file.
- [ ] **Step 4: Run** `npm run ci` — PASS.
- [ ] **Step 5: Commit** `feat: agy_quota tool and /agy-quota command`

### Task 6: Docs, commands, plugin option, version

**Files:**
- Modify: `README.md` — fork note at top (fork of davdittrich/agy-subagent 0.2.6 adding tiers and pacing); replace "Model Routing" with tiers (default chains table, entry syntax incl. `*-` optional version and level suffix), "Quota pacing" (stop/shift rules with the default numbers, `no_pacing`), "Tier config" (path, override, merge/validation), new error codes, `agy_quota` and `/agy-quota`.
- Modify: `skills/agy-subagent/SKILL.md` — routing by tier; `tier`, `no_pacing`; on `quota_low` / `quota_exhausted` / `throttled`: stop, report `reset`, ask before doing the work natively; low pace never stops delegation; check `agy_quota` before a fan-out of more than 3 calls.
- Modify: `commands/agy.md`, `commands/agy-search.md`, `commands/agy-review.md` — accept `--tier <fast|standard|deep>` and pass it as `tier`; same exit handling line.
- Modify: `.claude-plugin/plugin.json` — `version` 0.3.0, description mentions tiers and pacing, `userConfig.tiers_file` (string, default "") mapped to `AGY_SUBAGENT_CFG_TIERS_FILE` in `mcpServers.env`; `package.json` version 0.3.0.
- [ ] **Step 1:** Make the edits.
- [ ] **Step 2: Run** `npm run ci` and `grep -rn "gemini-4-hydrogen\` by default\|Every call runs on" README.md skills commands` — Expected: CI passes; grep finds nothing stale.
- [ ] **Step 3: Commit** `docs: tiers, pacing and agy_quota; release 0.3.0` (with rebuilt `dist/server.cjs`).

### Task 7: Live verification and the switch

- [ ] **Step 1:** Push `feat/tiers-pacing` to `origin`, merge into `main` (fast-forward), push `main`.
- [ ] **Step 2:** `cp ~/.config/agy-delegate/tiers.json ~/.config/agy-subagent/tiers.json` (create the directory).
- [ ] **Step 3:** Point the installed plugin at the fork: `claude plugin uninstall agy-subagent@agy-subagent`, `claude plugin marketplace remove agy-subagent`, `claude plugin marketplace add rominzxx/agy-subagent`, `claude plugin install agy-subagent@agy-subagent`; confirm `installed_plugins.json` shows version 0.3.0.
- [ ] **Step 4:** Live MCP probe against the installed `dist/server.cjs` (real agy): `agy_quota` returns both Gemini windows and `chains.fast[0] = "gemini-helium@high"`; `agy_run` search → `gemini-helium`; code → `gemini-4-neon`/`high` (or the paced tier, matching `tiers_now.code`).
- [ ] **Step 5:** Uninstall agy-delegate: `rm ~/.local/bin/agy-bridge` after reading it is the pinned wrapper; `claude plugin uninstall agy-delegate@agy-delegate-local`; `claude plugin marketplace remove agy-delegate-local`. Leave the repo and `~/.config/agy-delegate/` in place.
- [ ] **Step 6:** Rewrite the "Delegate to agy" section of `~/.claude/CLAUDE.md` for `agy_run` / `agy_quota` (same delegate/keep split; tiers via `tier`; check `agy_quota` before a fan-out; `quota_low`/`quota_exhausted`/`throttled` → stop and tell the user the reset, never do the work natively; Gemini models only; verify results; after an agy update run `agy_quota` and propose a `tiers.json` edit, never rewrite it unasked). Show the user the diff.
- [ ] **Step 7:** Update memory: the agy delegation setup note.
