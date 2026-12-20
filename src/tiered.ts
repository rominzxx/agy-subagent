// Tier selection, quota pacing and throttle fallback around AcpRunner.run.
import type { AcpRunner, AcpRunResult, ProgressInfo, SelectModel } from "./acp.js";
import { readTiersConfig, UsageReader } from "./quota.js";
import {
  ERROR_HINTS,
  validateRequest,
  type AgyRunError,
  type AgyRunSuccess,
  type ErrorCode,
} from "./routing.js";
import {
  TIER_ORDER,
  decideTier,
  iso,
  lastResort,
  parseResetDelaySeconds,
  quotaRows,
  resolveChain,
  levelSupported,
  stopCheck,
  type ChainEntry,
  type StopInfo,
  type Tier,
  type TiersConfig,
  type Window,
} from "./tiers.js";

export const sharedUsage = new UsageReader();

export interface TieredDeps {
  usage?: UsageReader;
  now?: () => Date;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

type RunOpts = { signal?: AbortSignal; onProgress?: (i: ProgressInfo) => void };

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Tier bookkeeping shared by every return path of one tiered call. */
class Ledger {
  warnings: string[] = [];
  modelsTried: string[] = [];
  windows: Window[] | null = null;
  tier = "";
  tierRequested = "";

  constructor(
    private readonly start: number,
    private readonly now: () => Date,
  ) {}

  private fields() {
    return {
      tier: this.tier,
      tier_requested: this.tierRequested,
      models_tried: [...this.modelsTried],
      quota: this.windows ? quotaRows(this.windows, this.now()) : null,
    };
  }

  private mergeWarnings(existing: string[] | undefined): string[] | undefined {
    const all = [...(existing ?? []), ...this.warnings];
    return all.length > 0 ? all : undefined;
  }

  decorate(res: AcpRunResult): AcpRunResult {
    if (res.ok) {
      const data: AgyRunSuccess = { ...res.data, ...this.fields() };
      const w = this.mergeWarnings(res.data.warnings);
      if (w) data.warnings = w;
      return { ok: true, data };
    }
    const error: AgyRunError = { ...res.error, ...this.fields() };
    const w = this.mergeWarnings(res.error.warnings);
    if (w) error.warnings = w;
    return { ok: false, error };
  }

  error(code: ErrorCode, message: string, extra: Partial<AgyRunError> = {}): AcpRunResult {
    return this.decorate({
      ok: false,
      error: {
        error_code: code,
        message,
        hint: ERROR_HINTS[code],
        session_id: null,
        usage: null,
        duration_ms: Date.now() - this.start,
        ...extra,
      },
    });
  }
}

function withReset(res: AcpRunResult, reset: StopInfo | { reset: string } | null): AcpRunResult {
  if (res.ok || !reset) return res;
  return { ok: false, error: { ...res.error, ...reset } };
}

export async function runTiered(
  runner: AcpRunner,
  raw: unknown,
  opts: RunOpts = {},
  deps: TieredDeps = {},
): Promise<AcpRunResult> {
  const start = Date.now();
  const usage = deps.usage ?? sharedUsage;
  const now = deps.now ?? (() => new Date());
  const sleep = deps.sleep ?? abortableSleep;
  const led = new Ledger(start, now);

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return runner.run(raw, opts);
  const { tier: tierArg, no_pacing: noPacingArg, ...rest } = raw as Record<string, unknown>;

  if (tierArg !== undefined && !TIER_ORDER.includes(tierArg as Tier)) {
    return led.error("invalid_request", `tier must be one of ${TIER_ORDER.join(", ")}.`);
  }
  if (noPacingArg !== undefined && typeof noPacingArg !== "boolean") {
    return led.error("invalid_request", "no_pacing must be a boolean.");
  }
  const noPacing = noPacingArg === true;

  // Let upstream validation reject bad requests before any quota work.
  const validated = validateRequest(rest);
  if (!validated.ok) return runner.run(rest, opts);
  const req = validated.value;

  const cfgRead = readTiersConfig();
  const cfg: TiersConfig = cfgRead.config;
  led.warnings.push(...cfgRead.warnings);

  const readUsage = async (fresh = false): Promise<Window[] | null> => {
    const r = await usage.read(fresh, opts.signal);
    if (r.windows === null) {
      led.warnings.push(r.warning);
      return null;
    }
    led.windows = r.windows;
    return r.windows;
  };
  const quotaLow = (stop: StopInfo) =>
    led.error(
      "quota_low",
      `Gemini ${stop.window} quota is at or below ${cfg.pacing.stop_pct}%; resets ${stop.reset}.`,
      { ...stop },
    );
  const resetFromMessage = (message: string): { reset: string } | null => {
    const s = parseResetDelaySeconds(message);
    return s === null ? null : { reset: iso(new Date(now().getTime() + s * 1000)) };
  };

  // Follow-up turns and pinned models: no tiers, no fallback; the stop still applies.
  if (req.sessionId !== undefined || req.model !== undefined) {
    const label = req.sessionId !== undefined ? "session" : "pinned";
    led.tier = label;
    led.tierRequested = label;
    if (tierArg !== undefined) {
      led.warnings.push(
        req.sessionId !== undefined
          ? "tier ignored because a follow-up keeps its session's model"
          : "tier ignored because model pins a model",
      );
    }
    if (!noPacing) {
      const ws = await readUsage();
      const stop = ws ? stopCheck(ws, now(), cfg.pacing.stop_pct) : null;
      if (stop) return quotaLow(stop);
    }
    const res = await runner.run(rest, opts);
    if (res.ok) {
      led.modelsTried.push(`${res.data.model}@${res.data.thought_level ?? "default"}`);
      return led.decorate(res);
    }
    if (res.error.error_code !== "quota_exhausted") return led.decorate(res);
    let reset: StopInfo | { reset: string } | null = resetFromMessage(res.error.message);
    if (!reset) {
      const ws = await readUsage(true);
      reset = ws ? stopCheck(ws, now(), cfg.pacing.stop_pct) : null;
    }
    return led.decorate(withReset(res, reset));
  }

  // Tiered turn 1.
  const requested: Tier =
    (tierArg as Tier | undefined) ?? cfg.type_tiers[req.taskTypeExplicit ?? "code"] ?? "standard";
  let tier = requested;
  if (!noPacing) {
    const ws = await readUsage();
    if (ws) {
      const d = decideTier(requested, ws, now(), cfg.pacing);
      if (d.stop) {
        led.tier = requested;
        led.tierRequested = requested;
        return quotaLow(d.stop);
      }
      tier = d.tier;
    }
  }
  led.tier = tier;
  led.tierRequested = requested;

  const levelFor = (e: ChainEntry) => req.thoughtLevel ?? e.level;
  let chain: ChainEntry[] | null = null;
  const selectModel: SelectModel = (live) => {
    const r = resolveChain(cfg.tiers[tier], live, cfg.exclude);
    chain = r.chain;
    const forced = req.thoughtLevel;
    if (forced !== undefined) {
      // An explicit thought_level applies to every entry: keep models that offer it, once each.
      const seen = new Set<string>();
      const fit = chain.filter(
        (c) => levelSupported(c.model, forced, live) && !seen.has(c.model) && !!seen.add(c.model),
      );
      if (fit.length > 0) chain = fit;
      else led.warnings.push(`no model in tier ${tier} lists thought_level ${forced}; trying anyway`);
    }
    if (chain.length === 0) {
      const lr = lastResort(live, cfg.exclude);
      if (!lr) {
        return { ok: false, error_code: "model_not_found", message: "No live Gemini model matches any tier." };
      }
      led.warnings.push(
        `tier ${tier}: no pattern matched a live model (${r.dead.join(", ")}); using last resort ${lr.model}`,
      );
      chain = [lr];
    }
    return { ok: true, model: chain[0]!.model, thoughtLevel: levelFor(chain[0]!) };
  };

  // The budget starts after the pacing read, so a slow /usage never eats the caller's timeout.
  const deadline = req.timeoutMs !== undefined ? Date.now() + req.timeoutMs : null;
  const resets: string[] = [];
  let idx = 0;
  let waited = false;
  for (;;) {
    const remaining = deadline === null ? undefined : deadline - Date.now();
    if (remaining !== undefined && remaining <= 0) {
      return led.error("timeout", `agy_run timed out after ${req.timeoutMs} ms.`);
    }
    const attemptArgs: Record<string, unknown> = { ...rest };
    if (remaining !== undefined) attemptArgs.timeout_ms = remaining;
    let res: AcpRunResult;
    let entry: ChainEntry;
    if (chain === null) {
      res = await runner.run(attemptArgs, { ...opts, selectModel });
      if (chain === null) return led.decorate(res); // failed before a model was chosen
      entry = (chain as ChainEntry[])[0]!;
    } else {
      entry = chain[idx]!;
      attemptArgs.model = entry.model;
      const level = levelFor(entry);
      if (level !== null) attemptArgs.thought_level = level;
      res = await runner.run(attemptArgs, opts);
    }
    led.modelsTried.push(
      res.ok
        ? `${res.data.model}@${res.data.thought_level ?? "default"}`
        : `${entry.model}@${levelFor(entry) ?? "default"}`,
    );
    if (res.ok || res.error.error_code !== "quota_exhausted") return led.decorate(res);
    const failed = res.error;
    // Called only when the call goes on to another attempt, so nothing is reported twice.
    const carry = () => {
      led.warnings.push(...(failed.warnings ?? []));
      const n = failed.tool_calls_count ?? 0;
      if (n > 0) {
        led.warnings.push(
          `attempt on ${entry.model}@${levelFor(entry) ?? "default"} made ${n} tool call(s) before it was throttled; ` +
            "its changes may be partial and the task was run again",
        );
      }
    };

    // Throttled: wait briefly once, else check the pool, else the next model.
    const delay = parseResetDelaySeconds(res.error.message);
    if (delay !== null) resets.push(iso(new Date(now().getTime() + delay * 1000)));
    if (delay !== null && delay <= cfg.pacing.max_wait_s && !waited) {
      waited = true;
      const left = deadline === null ? Infinity : deadline - Date.now();
      if (delay * 1000 >= left) {
        return led.error("timeout", `agy_run timed out after ${req.timeoutMs} ms waiting out a throttle.`);
      }
      try {
        await sleep(delay * 1000, opts.signal);
      } catch {
        return led.error("protocol_error", "agy_run was cancelled by the client.");
      }
      carry();
      continue;
    }
    const ws = await readUsage(true);
    const stop = ws ? stopCheck(ws, now(), cfg.pacing.stop_pct) : null;
    if (stop) return led.decorate(withReset(res, stop));
    carry();
    idx += 1;
    waited = false;
    if (idx >= (chain as ChainEntry[]).length) {
      const latest = resets.sort().at(-1);
      return led.error(
        "throttled",
        `Every model in the ${tier} tier is throttled.${latest ? ` Retry after ${latest}.` : ""}`,
        latest ? { reset: latest } : {},
      );
    }
  }
}
