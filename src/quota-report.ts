// The agy_quota report: Gemini windows with pace, the tier each task type would run now,
// each tier's resolved chain, and model coverage problems.
import { parseCmdSetting, readTiersConfig, runCapture, type UsageReader } from "./quota.js";
import { readSetting } from "./routing.js";
import {
  TIER_ORDER,
  checkModels,
  decideTier,
  quotaRows,
  resolveChain,
  stopCheck,
  type QuotaRow,
  type StopInfo,
  type Tier,
} from "./tiers.js";

export interface QuotaReport {
  quota: QuotaRow[] | null;
  stop: StopInfo | null;
  warnings: string[];
  tiers_now: Record<"search" | "code" | "review", Tier>;
  chains: Record<Tier, string[]>;
  uncovered: string[];
  dead_patterns: Partial<Record<Tier, string[]>>;
  models_source: "acp" | "agy models" | "none";
}

const LEVEL_SUFFIX_RX = /-(low|medium|high|xhigh|max)$/;

/** Gemini base ids from `agy models` (id<TAB>name lines, suffixed ids). */
export function baseIdsFromAgyModels(text: string): string[] {
  const out = new Set<string>();
  for (const line of text.split(/\r?\n/)) {
    const id = line.split("\t")[0]!.trim();
    if (id.startsWith("gemini-")) out.add(id.replace(LEVEL_SUFFIX_RX, ""));
  }
  return [...out];
}

export async function quotaReport(deps: {
  usage: UsageReader;
  liveModels: readonly string[];
  now?: () => Date;
}): Promise<QuotaReport> {
  const now = deps.now ?? (() => new Date());
  const { config, warnings } = readTiersConfig();

  let live = [...deps.liveModels];
  let source: QuotaReport["models_source"] = "acp";
  if (live.length === 0) {
    const cmd = parseCmdSetting(readSetting("MODELS_CMD")) ?? ["agy", "models"];
    const r = await runCapture(cmd, 20_000);
    if (r.ok) {
      live = baseIdsFromAgyModels(r.stdout);
      source = "agy models";
    }
    if (live.length === 0) {
      source = "none";
      warnings.push(`could not list models (${r.ok ? "no Gemini ids" : r.reason}); chains are empty`);
    }
  }

  const u = await deps.usage.read(true);
  if (u.windows === null) warnings.push(u.warning);
  const ws = u.windows;
  const t = now();

  const tierNow = (requested: Tier): Tier =>
    ws ? decideTier(requested, ws, t, config.pacing).tier : requested;
  const typeTier = (k: string): Tier => config.type_tiers[k] ?? "standard";

  const chains = {} as Record<Tier, string[]>;
  for (const tier of TIER_ORDER) {
    chains[tier] = resolveChain(config.tiers[tier], live, config.exclude).chain.map(
      (e) => `${e.model}@${e.level ?? "default"}`,
    );
  }
  const coverage = live.length > 0 ? checkModels(live, config) : { uncovered: [], dead_patterns: {} };

  return {
    quota: ws ? quotaRows(ws, t) : null,
    stop: ws ? stopCheck(ws, t, config.pacing.stop_pct) : null,
    warnings,
    tiers_now: {
      search: tierNow(typeTier("search")),
      code: tierNow(typeTier("code")),
      review: tierNow(typeTier("review")),
    },
    chains,
    uncovered: coverage.uncovered,
    dead_patterns: coverage.dead_patterns,
    models_source: source,
  };
}
