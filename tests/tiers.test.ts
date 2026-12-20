import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  TIER_ORDER,
  loadConfig,
  parseEntry,
  baseIds,
  resolvePattern,
  resolveChain,
  lastResort,
  parseUsage,
  pace,
  stopCheck,
  decideTier,
  parseResetDelaySeconds,
  isThrottle,
  quotaRows,
  checkModels,
  levelSupported,
  type Window,
} from "../src/tiers.js";

const DEFAULTS = JSON.parse(
  readFileSync(new URL("../config/tiers.default.json", import.meta.url), "utf8"),
);

// Real `agy acp` model list from agy 1.6.1.
const LIVE = [
  "gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen",
  "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
  "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
  "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
  "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-medium", "gemini-helium-low",
  "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium",
  "gemini-4-hydrogen-low", "claude-opus-5-5-high",
];
const EXCL = ["orchestrator", "argon"];
const NOW = new Date("2026-11-26T12:00:00Z");

const e = (model: string, level: string | null) => ({ model, level });

function win(kind: "weekly" | "five_hour", pct: number, reset: string, pool = "Gemini Models"): Window {
  return { pool, kind, remainingPct: pct, reset: new Date(reset) };
}

describe("parseEntry", () => {
  it("splits a trailing level from the base pattern", () => {
    assert.deepEqual(parseEntry("gemini-*-helium-high"), { base: "gemini-*-helium", level: "high" });
    assert.deepEqual(parseEntry("gemini-*-hydrogen-xhigh"), { base: "gemini-*-hydrogen", level: "xhigh" });
  });
  it("maps max to xhigh", () => {
    assert.deepEqual(parseEntry("gemini-*-neon-max"), { base: "gemini-*-neon", level: "xhigh" });
  });
  it("leaves an unsuffixed entry with a null level", () => {
    assert.deepEqual(parseEntry("gemini-helium"), { base: "gemini-helium", level: null });
  });
});

describe("baseIds", () => {
  it("keeps only unsuffixed gemini ids", () => {
    assert.deepEqual(baseIds(LIVE), [
      "gemini-4-neon", "gemini-4-carbon", "gemini-helium", "gemini-4-hydrogen",
      "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
    ]);
  });
});

describe("resolvePattern", () => {
  it("treats the first *- as an optional version", () => {
    assert.equal(resolvePattern("gemini-*-helium", ["gemini-helium"]), "gemini-helium");
  });
  it("prefers the newest version, versioned over unversioned", () => {
    assert.equal(resolvePattern("gemini-*-helium", ["gemini-helium", "gemini-5-helium"]), "gemini-5-helium");
    assert.equal(resolvePattern("gemini-*-neon", ["gemini-4-neon", "gemini-4.5-neon"]), "gemini-4.5-neon");
  });
  it("does not match other families or prefixes", () => {
    assert.equal(resolvePattern("gemini-*-helium", ["gemini-pro-helium", "gemini-heliumx"]), null);
  });
  it("matches a literal id", () => {
    assert.equal(resolvePattern("gemini-helium", ["gemini-helium"]), "gemini-helium");
  });
});

describe("resolveChain", () => {
  it("resolves the default fast chain to helium first", () => {
    const r = resolveChain(DEFAULTS.tiers.fast, LIVE, EXCL);
    assert.deepEqual(r.chain, [
      e("gemini-helium", "high"), e("gemini-4-hydrogen", "high"),
      e("gemini-helium", "medium"), e("gemini-4-hydrogen", "medium"),
    ]);
    assert.deepEqual(r.dead, []);
  });
  it("resolves the default standard and deep chains", () => {
    assert.deepEqual(resolveChain(DEFAULTS.tiers.standard, LIVE, EXCL).chain, [
      e("gemini-4-neon", "high"), e("gemini-helium", "xhigh"),
      e("gemini-4-hydrogen", "xhigh"), e("gemini-4-neon", "medium"),
    ]);
    assert.deepEqual(resolveChain(DEFAULTS.tiers.deep, LIVE, EXCL).chain, [
      e("gemini-4-carbon", "high"), e("gemini-4-neon", "xhigh"), e("gemini-4-neon", "high"),
    ]);
  });
  it("drops duplicate (model, level) pairs", () => {
    assert.deepEqual(
      resolveChain(["gemini-*-neon-high", "gemini-4-neon-high"], LIVE, EXCL).chain,
      [e("gemini-4-neon", "high")],
    );
  });
  it("reports dead patterns", () => {
    const live = LIVE.filter((m) => !m.includes("carbon"));
    const r = resolveChain(DEFAULTS.tiers.deep, live, EXCL);
    assert.deepEqual(r.dead, ["gemini-*-carbon-high"]);
    assert.deepEqual(r.chain, [e("gemini-4-neon", "xhigh"), e("gemini-4-neon", "high")]);
  });
  it("never resolves to an excluded or non-gemini model", () => {
    const r = resolveChain(["gemini-*-orchestrator", "claude-*-opus"], LIVE, EXCL);
    assert.deepEqual(r.chain, []);
  });
});

describe("lastResort", () => {
  it("picks the newest non-excluded gemini base id at high", () => {
    assert.deepEqual(
      lastResort(["gemini-5-orchestrator", "gemini-5-argon", "gemini-5-boron", "claude-x"], EXCL),
      e("gemini-5-boron", "high"),
    );
  });
  it("returns null with no gemini models", () => {
    assert.equal(lastResort(["claude-x"], []), null);
  });
});

const USAGE = [
  "Gemini Models\tWeekly Limit Remaining\t93%\t2026-12-03T07:00:00Z",
  "Gemini Models\tFive Hour Limit Remaining\t80%\t2026-11-26T14:30:00Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t2026-12-03T07:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t3%\t2026-11-26T14:30:00Z",
  "garbage line",
  "Gemini Models\tSomething Else\t5%\t2026-11-26T14:30:00Z",
].join("\n");

describe("parseUsage", () => {
  it("parses the known windows and skips garbage", () => {
    const ws = parseUsage(USAGE);
    assert.equal(ws.length, 4);
    assert.deepEqual(ws[0], win("weekly", 93, "2026-12-03T07:00:00Z"));
    assert.deepEqual(ws[1], win("five_hour", 80, "2026-11-26T14:30:00Z"));
  });
});

describe("pace and stop", () => {
  it("pace is remaining fraction over time fraction left", () => {
    // five-hour window with 2.5h left and 50% remaining -> pace 1
    assert.equal(pace(win("five_hour", 50, "2026-11-26T14:30:00Z"), NOW), 1);
    assert.equal(pace(win("five_hour", 50, "2026-11-26T11:00:00Z"), NOW), Infinity);
  });
  it("stop picks the latest breaching Gemini reset and ignores Claude", () => {
    const ws = parseUsage(USAGE);
    assert.equal(stopCheck(ws, NOW, 5), null);
    const low = [
      win("weekly", 4, "2026-12-03T07:00:00Z"),
      win("five_hour", 2, "2026-11-26T14:30:00Z"),
    ];
    assert.deepEqual(stopCheck(low, NOW, 5), { reset: "2026-12-03T07:00:00Z", window: "weekly" });
  });
});

describe("decideTier", () => {
  const P = DEFAULTS.pacing;
  it("stops at or below stop_pct without shifting", () => {
    const d = decideTier("standard", [win("weekly", 5, "2026-12-03T07:00:00Z")], NOW, P);
    assert.deepEqual(d, {
      tier: "standard", tierRequested: "standard", shift: 0,
      stop: { reset: "2026-12-03T07:00:00Z", window: "weekly" },
    });
  });
  it("ignores Claude-pool windows", () => {
    const d = decideTier("standard", [win("weekly", 1, "2026-12-03T07:00:00Z", "Claude and GPT models")], NOW, P);
    assert.equal(d.stop, null);
    assert.equal(d.tier, "standard");
  });
  it("shifts down on low pace and clamps at fast", () => {
    // weekly 10% with ~6.8 days left -> pace ~0.1
    const ws = [win("weekly", 10, "2026-12-03T07:00:00Z")];
    assert.equal(decideTier("standard", ws, NOW, P).tier, "fast");
    assert.equal(decideTier("fast", ws, NOW, P).tier, "fast");
    assert.equal(decideTier("standard", ws, NOW, P).shift, -1);
  });
  it("shifts up on surplus near a five-hour reset and clamps at deep", () => {
    const ws = [win("five_hour", 90, "2026-11-26T12:30:00Z"), win("weekly", 100, "2026-11-27T00:00:00Z")];
    assert.equal(decideTier("standard", ws, NOW, P).tier, "deep");
    assert.equal(decideTier("deep", ws, NOW, P).tier, "deep");
  });
  it("does not shift up when the five-hour reset is far", () => {
    const ws = [win("five_hour", 99, "2026-11-26T16:00:00Z")];
    assert.equal(decideTier("standard", ws, NOW, P).tier, "standard");
  });
  it("ignores windows whose reset has passed", () => {
    const ws = [win("weekly", 1, "2026-11-26T11:00:00Z")];
    const d = decideTier("standard", ws, NOW, P);
    assert.equal(d.stop, null);
    assert.equal(d.tier, "standard");
  });
  it("exports the tier order", () => {
    assert.deepEqual([...TIER_ORDER], ["fast", "standard", "deep"]);
  });
});

describe("throttle parsing", () => {
  const REAL =
    "RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2m";
  it("reads reset delays", () => {
    assert.equal(parseResetDelaySeconds(REAL), 120);
    assert.equal(parseResetDelaySeconds("reset after 1h30m"), 5400);
    assert.equal(parseResetDelaySeconds("reset after 1.5s"), 2);
    assert.equal(parseResetDelaySeconds("reset after 250ms"), 1);
    assert.equal(parseResetDelaySeconds("RESOURCE_EXHAUSTED"), null);
  });
  it("classifies throttles only in an HTTP context", () => {
    assert.equal(isThrottle(REAL), true);
    assert.equal(isThrottle("RESOURCE_EXHAUSTED: HTTP 429"), true);
    assert.equal(isThrottle("429 Too Many Requests"), true);
    assert.equal(isThrottle("error at line 429"), false);
  });
});

describe("loadConfig", () => {
  it("returns defaults with no user file", () => {
    assert.deepEqual(loadConfig(null), { config: DEFAULTS, warnings: [] });
  });
  it("merges a partial pacing section", () => {
    const { config, warnings } = loadConfig('{"pacing":{"stop_pct":10}}');
    assert.equal(config.pacing.stop_pct, 10);
    assert.equal(config.pacing.down_below, 0.8);
    assert.deepEqual(warnings, []);
  });
  it("falls back per section on a wrong type", () => {
    const { config, warnings } = loadConfig('{"pacing":5}', "x.json");
    assert.deepEqual(config.pacing, DEFAULTS.pacing);
    assert.equal(warnings.length, 1);
  });
  it("falls back entirely on invalid JSON", () => {
    const { config, warnings } = loadConfig("not json", "x.json");
    assert.deepEqual(config, DEFAULTS);
    assert.equal(warnings.length, 1);
  });
  it("accepts the user's old agy-delegate file with max levels and extra type keys", () => {
    const old = {
      tiers: {
        ...DEFAULTS.tiers,
        fast: [...DEFAULTS.tiers.fast, "gemini-*-hydrogen-low"],
        deep: ["gemini-*-carbon-high", "gemini-*-neon-max"],
      },
      type_tiers: { search: "fast", code: "standard", analysis: "standard", review: "deep", implement: "deep" },
    };
    const { config, warnings } = loadConfig(JSON.stringify(old));
    assert.deepEqual(warnings, []);
    assert.deepEqual(resolveChain(config.tiers.deep, LIVE, EXCL).chain, [
      e("gemini-4-carbon", "high"), e("gemini-4-neon", "xhigh"),
    ]);
  });
  it("does not share state between calls", () => {
    const a = loadConfig(null).config;
    a.exclude.push("neon");
    assert.deepEqual(loadConfig(null).config.exclude, ["orchestrator", "argon"]);
  });
});

describe("quotaRows and checkModels", () => {
  it("lists Gemini windows with rounded pace", () => {
    const rows = quotaRows(parseUsage(USAGE), NOW);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows[1], { window: "five_hour", remaining_pct: 80, reset: "2026-11-26T14:30:00Z", pace: 1.6 });
  });
  it("finds no dead patterns on the live list and ignores excluded/claude", () => {
    const r = checkModels(LIVE, DEFAULTS);
    assert.deepEqual(r.dead_patterns, {});
    assert.ok(r.uncovered.every((m) => !m.includes("orchestrator") && !m.startsWith("claude-")));
  });
});

describe("level support", () => {
  it("treats an entry as dead when the live list offers the model but not that level", () => {
    const r = resolveChain(["gemini-*-carbon-xhigh", "gemini-*-neon-xhigh"], LIVE, EXCL);
    assert.deepEqual(r.chain, [e("gemini-4-neon", "xhigh")]);
    assert.deepEqual(r.dead, ["gemini-*-carbon-xhigh"]);
  });
  it("accepts any level when the live list has no suffixed ids for the model", () => {
    const r = resolveChain(["gemini-*-carbon-xhigh"], ["gemini-4-carbon"], EXCL);
    assert.deepEqual(r.chain, [e("gemini-4-carbon", "xhigh")]);
  });
  it("levelSupported checks one model and level", () => {
    assert.equal(levelSupported("gemini-4-carbon", "xhigh", LIVE), false);
    assert.equal(levelSupported("gemini-4-carbon", "high", LIVE), true);
    assert.equal(levelSupported("gemini-4-carbon", "xhigh", ["gemini-4-carbon"]), true);
  });
});
