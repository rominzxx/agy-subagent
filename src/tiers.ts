// Pure tier selection, quota pacing, config and throttle parsing for agy_run.
// Ported from the agy-delegate fork's scripts/agy_select.py.
import defaultsJson from "../config/tiers.default.json" with { type: "json" };

export type Tier = "fast" | "standard" | "deep";
export const TIER_ORDER: readonly Tier[] = ["fast", "standard", "deep"];
export type Level = "low" | "medium" | "high" | "xhigh";

export interface Pacing {
  stop_pct: number;
  down_below: number;
  up_at: number;
  up_within_min: number;
  max_wait_s: number;
}

export interface TiersConfig {
  tiers: Record<Tier, string[]>;
  type_tiers: Record<string, Tier>;
  exclude: string[];
  pacing: Pacing;
}

export interface ChainEntry {
  model: string;
  /** null = use the task type's default thought level */
  level: Level | null;
}

export type WindowKind = "weekly" | "five_hour";

export interface Window {
  pool: string;
  kind: WindowKind;
  remainingPct: number;
  reset: Date;
}

export interface StopInfo {
  reset: string;
  window: WindowKind;
}

export interface Decision {
  tier: Tier;
  tierRequested: Tier;
  shift: number;
  stop: StopInfo | null;
}

export interface QuotaRow {
  window: WindowKind;
  remaining_pct: number;
  reset: string;
  pace: number | null;
}

export const GEMINI_POOL = "Gemini Models";
const LABELS: Record<string, { kind: WindowKind; lengthMs: number }> = {
  "Weekly Limit Remaining": { kind: "weekly", lengthMs: 7 * 24 * 3600 * 1000 },
  "Five Hour Limit Remaining": { kind: "five_hour", lengthMs: 5 * 3600 * 1000 },
};
const WINDOW_MS: Record<WindowKind, number> = {
  weekly: 7 * 24 * 3600 * 1000,
  five_hour: 5 * 3600 * 1000,
};
const VERSION = "[0-9]+(?:\\.[0-9]+)*";
const LEVEL_SUFFIX_RX = /-(low|medium|high|xhigh|max)$/;

export function iso(d: Date): string {
  return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function defaults(): TiersConfig {
  return structuredClone(defaultsJson) as TiersConfig;
}

// ---- config -----------------------------------------------------------------

const isNum = (v: unknown): boolean => typeof v === "number" && Number.isFinite(v);
const isStrList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const SECTION_CHECKS: Record<keyof TiersConfig, (v: unknown) => boolean> = {
  tiers: (v) =>
    isObj(v) &&
    Object.keys(v).length === TIER_ORDER.length &&
    TIER_ORDER.every((t) => isStrList(v[t])),
  type_tiers: (v) =>
    isObj(v) && Object.values(v).every((t) => TIER_ORDER.includes(t as Tier)),
  exclude: isStrList,
  pacing: (v) =>
    isObj(v) &&
    Object.values(v).every(isNum) &&
    ["stop_pct", "down_below", "up_at", "up_within_min", "max_wait_s"].every((k) => k in v),
};

/** Merge a user config (JSON text) over the defaults. Missing: silent; malformed: warning. */
export function loadConfig(
  userText: string | null,
  source = "tiers.json",
): { config: TiersConfig; warnings: string[] } {
  const cfg = defaults() as unknown as Record<string, unknown>;
  const warnings: string[] = [];
  if (userText === null) return { config: cfg as unknown as TiersConfig, warnings };
  let user: unknown;
  try {
    user = JSON.parse(userText);
    if (!isObj(user)) throw new Error("top level must be an object");
  } catch (err) {
    warnings.push(`config ${source} unusable (${(err as Error).message}); using defaults`);
    return { config: defaults(), warnings };
  }
  for (const [k, v] of Object.entries(user)) {
    const cur = cfg[k];
    cfg[k] = isObj(cur) && isObj(v) ? { ...cur, ...v } : v;
  }
  const fresh = defaults();
  for (const key of Object.keys(SECTION_CHECKS) as Array<keyof TiersConfig>) {
    if (!SECTION_CHECKS[key](cfg[key])) {
      warnings.push(`config ${source}: section '${key}' has wrong type; using defaults`);
      cfg[key] = fresh[key];
    }
  }
  return { config: cfg as unknown as TiersConfig, warnings };
}

// ---- model patterns ---------------------------------------------------------

export function parseEntry(entry: string): { base: string; level: Level | null } {
  const m = LEVEL_SUFFIX_RX.exec(entry);
  if (!m) return { base: entry, level: null };
  const level = (m[1] === "max" ? "xhigh" : m[1]) as Level;
  return { base: entry.slice(0, m.index), level };
}

/** Live ids that start gemini- and carry no thought-level suffix. */
export function baseIds(live: readonly string[]): string[] {
  return live.filter((m) => m.startsWith("gemini-") && !LEVEL_SUFFIX_RX.test(m));
}

function patternRx(base: string): RegExp {
  const parts = base.split("*");
  let out = "";
  let first = true;
  parts.forEach((part, i) => {
    if (i === 0) {
      out += escapeRx(part);
      return;
    }
    // part follows a "*": the first "*-" is an optional version segment.
    if (first && part.startsWith("-")) {
      first = false;
      // drop the "-" that precedes "*" in the output so "gemini-*-x" matches "gemini-x"
      out = out.endsWith("-") ? out.slice(0, -1) + `-(?:(${VERSION})-)?` : out + `(?:(${VERSION})-)?`;
      out += escapeRx(part.slice(1));
    } else {
      out += `(${VERSION})` + escapeRx(part);
    }
  });
  return new RegExp(`^${out}$`);
}

function escapeRx(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function versionKey(m: RegExpExecArray): number[] {
  const v = m.slice(1).find((g) => g !== undefined);
  return v ? v.split(".").map(Number) : [];
}

function cmpKeys(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (i >= a.length) return -1;
    if (i >= b.length) return 1;
    if (a[i] !== b[i]) return a[i]! - b[i]!;
  }
  return 0;
}

/** Newest id fully matching the base pattern (versioned beats unversioned). */
export function resolvePattern(base: string, ids: readonly string[]): string | null {
  const rx = patternRx(base);
  let best: { id: string; key: number[] } | null = null;
  for (const id of ids) {
    const m = rx.exec(id);
    if (!m) continue;
    const key = versionKey(m);
    if (!best || cmpKeys(key, best.key) > 0) best = { id, key };
  }
  return best?.id ?? null;
}

/**
 * Whether the live list offers `level` for `model`. agy lists suffixed ids
 * (gemini-4-carbon-high) next to base ids; when any exist for the model, the
 * level must be among them. With none listed, any level is assumed to work.
 */
export function levelSupported(model: string, level: Level, live: readonly string[]): boolean {
  const offered = live.filter((m) => m !== model && m.replace(LEVEL_SUFFIX_RX, "") === model);
  return offered.length === 0 || offered.includes(`${model}-${level}`);
}

function pool(live: readonly string[], exclude: readonly string[]): string[] {
  return baseIds(live).filter((m) => !exclude.some((x) => m.includes(x)));
}

export function resolveChain(
  patterns: readonly string[],
  live: readonly string[],
  exclude: readonly string[],
): { chain: ChainEntry[]; dead: string[] } {
  const ids = pool(live, exclude);
  const chain: ChainEntry[] = [];
  const dead: string[] = [];
  const seen = new Set<string>();
  for (const p of patterns) {
    const { base, level } = parseEntry(p);
    const model = resolvePattern(base, ids);
    if (!model || (level !== null && !levelSupported(model, level, live))) {
      dead.push(p);
      continue;
    }
    const k = `${model}@${level ?? ""}`;
    if (seen.has(k)) continue;
    seen.add(k);
    chain.push({ model, level });
  }
  return { chain, dead };
}

/** Newest non-excluded Gemini base id at high, for when a whole chain is dead. */
export function lastResort(live: readonly string[], exclude: readonly string[]): ChainEntry | null {
  const rx = new RegExp(`^gemini-(?:(${VERSION})-)?`);
  let best: { id: string; key: number[] } | null = null;
  for (const id of pool(live, exclude)) {
    const key = versionKey(rx.exec(id)!);
    if (!best || cmpKeys(key, best.key) > 0) best = { id, key };
  }
  return best ? { model: best.id, level: "high" } : null;
}

// ---- usage and pacing -------------------------------------------------------

export function parseUsage(text: string): Window[] {
  const out: Window[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split("\t");
    if (f.length < 4) continue;
    const label = LABELS[f[1]!.trim()];
    if (!label) continue;
    const pct = Number(f[2]!.trim().replace(/%$/, ""));
    const reset = new Date(f[3]!.trim());
    if (!Number.isFinite(pct) || Number.isNaN(reset.getTime())) continue;
    out.push({ pool: f[0]!.trim(), kind: label.kind, remainingPct: pct, reset });
  }
  return out;
}

export function pace(w: Window, now: Date): number {
  const left = w.reset.getTime() - now.getTime();
  if (left <= 0) return Infinity;
  return w.remainingPct / 100 / (left / WINDOW_MS[w.kind]);
}

function liveGemini(windows: readonly Window[], now: Date): Window[] {
  return windows.filter((w) => w.pool === GEMINI_POOL && w.reset.getTime() > now.getTime());
}

/** The live Gemini window at or below stopPct that resets last (the pool is blocked until then). */
export function stopCheck(windows: readonly Window[], now: Date, stopPct: number): StopInfo | null {
  const low = liveGemini(windows, now).filter((w) => w.remainingPct <= stopPct);
  if (low.length === 0) return null;
  const w = low.reduce((a, b) => (b.reset > a.reset ? b : a));
  return { reset: iso(w.reset), window: w.kind };
}

export function decideTier(
  requested: Tier,
  windows: readonly Window[],
  now: Date,
  pacing: Pacing,
): Decision {
  const stop = stopCheck(windows, now, pacing.stop_pct);
  if (stop) return { tier: requested, tierRequested: requested, shift: 0, stop };
  const ws = liveGemini(windows, now);
  let shift = 0;
  if (ws.length > 0) {
    const low = Math.min(...ws.map((w) => pace(w, now)));
    const nearFive = ws.some(
      (w) =>
        w.kind === "five_hour" &&
        w.reset.getTime() - now.getTime() <= pacing.up_within_min * 60_000,
    );
    if (low < pacing.down_below) shift = -1;
    else if (low >= pacing.up_at && nearFive) shift = 1;
  }
  const from = TIER_ORDER.indexOf(requested);
  const idx = Math.min(Math.max(from + shift, 0), TIER_ORDER.length - 1);
  return { tier: TIER_ORDER[idx]!, tierRequested: requested, shift: idx - from, stop: null };
}

export function quotaRows(windows: readonly Window[], now: Date): QuotaRow[] {
  return windows
    .filter((w) => w.pool === GEMINI_POOL)
    .map((w) => {
      const p = pace(w, now);
      return {
        window: w.kind,
        remaining_pct: w.remainingPct,
        reset: iso(w.reset),
        pace: p === Infinity ? null : Math.round(p * 100) / 100,
      };
    });
}

// ---- throttles --------------------------------------------------------------

// A 429 counts only in an HTTP-status context; a bare number elsewhere never reads as a throttle.
const THROTTLE_RX =
  /RESOURCE_EXHAUSTED|exhausted your capacity|\b(?:code|HTTP|status)\s*:?\s*429\b|\b429\s+Too\s+Many|\(429\)/i;
const UNIT_S: Record<string, number> = { ms: 0.001, s: 1, m: 60, h: 3600 };

export function isThrottle(message: string): boolean {
  return THROTTLE_RX.test(message);
}

/** Seconds from "reset after 1h30m" style text, rounded up; null when absent. */
export function parseResetDelaySeconds(message: string): number | null {
  const m = /reset after\s*((?:\d+(?:\.\d+)?(?:ms|h|m|s)\s*)+)/i.exec(message);
  if (!m) return null;
  let total = 0;
  for (const t of m[1]!.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)) {
    total += Number(t[1]) * UNIT_S[t[2]!]!;
  }
  return Math.ceil(total - 1e-9);
}

// ---- model coverage ---------------------------------------------------------

export function checkModels(
  live: readonly string[],
  config: TiersConfig,
): { uncovered: string[]; dead_patterns: Partial<Record<Tier, string[]>> } {
  const covered = new Set<string>();
  const dead: Partial<Record<Tier, string[]>> = {};
  for (const t of TIER_ORDER) {
    const r = resolveChain(config.tiers[t], live, config.exclude);
    r.chain.forEach((c) => covered.add(c.model));
    if (r.dead.length > 0) dead[t] = r.dead;
  }
  return {
    uncovered: pool(live, config.exclude).filter((m) => !covered.has(m)),
    dead_patterns: dead,
  };
}
