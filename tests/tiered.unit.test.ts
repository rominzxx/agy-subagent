import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { AcpRunner, AcpRunResult, SelectModel } from "../src/acp.js";
import { UsageReader } from "../src/quota.js";
import { runTiered } from "../src/tiered.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = [process.execPath, path.join(here, "fake-usage.mjs")];
const LIVE = ["gemini-helium", "gemini-4-hydrogen", "gemini-4-neon", "gemini-4-carbon"];

const saved = { ...process.env };
let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tiered-unit-"));
  process.env.AGY_SUBAGENT_TIERS_FILE = path.join(dir, "missing.json");
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});

type Attempt = { args: Record<string, unknown>; model: string };

/** A runner that answers each attempt from a script, recording what it was asked. */
function stubRunner(script: Array<(model: string) => AcpRunResult>) {
  const attempts: Attempt[] = [];
  const runner = {
    lastLiveModels: LIVE,
    async run(raw: Record<string, unknown>, opts: { selectModel?: SelectModel }) {
      let model = raw.model as string | undefined;
      if (model === undefined && opts.selectModel) {
        const sel = opts.selectModel(LIVE);
        assert.ok(sel.ok);
        model = sel.model;
      }
      attempts.push({ args: raw, model: model! });
      return script[attempts.length - 1]!(model!);
    },
  };
  return { runner: runner as unknown as AcpRunner, attempts };
}
const ok = (model: string): AcpRunResult => ({
  ok: true,
  data: {
    session_id: "s", model, thought_level: "high", response: "pong", tool_calls_count: 0,
    usage: null, duration_ms: 1, stop_reason: "end_turn",
  },
});
const throttled = (warnings?: string[]): AcpRunResult => ({
  ok: false,
  error: {
    error_code: "quota_exhausted", message: "RESOURCE_EXHAUSTED: reset after 2m", hint: "",
    session_id: null, usage: null, duration_ms: 1, ...(warnings ? { warnings } : {}),
  },
});

describe("runTiered budget and warnings", () => {
  it("does not charge the pacing read to timeout_ms", async () => {
    process.env.FAKE_USAGE_HANG = "1";
    const usage = new UsageReader({ cmd: FAKE, timeoutMs: 400 });
    const { runner } = stubRunner([ok]);
    const res = await runTiered(runner, { prompt: "hi", timeout_ms: 200 }, {}, { usage });
    assert.equal(res.ok, true, JSON.stringify(res));
  });

  it("keeps a throttled attempt's warnings in the final result", async () => {
    const usageFile = path.join(dir, "usage.txt");
    fs.writeFileSync(usageFile, "");
    process.env.FAKE_USAGE_FILE = usageFile;
    const usage = new UsageReader({ cmd: FAKE });
    const { runner, attempts } = stubRunner([() => throttled(["deny_exec was not enforced"]), ok]);
    const res = await runTiered(runner, { prompt: "hi" }, {}, { usage });
    assert.equal(res.ok, true);
    assert.equal(attempts.length, 2);
    assert.ok(res.ok && res.data.warnings?.includes("deny_exec was not enforced"));
  });
});
