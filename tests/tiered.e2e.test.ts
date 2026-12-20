import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const serverCjsPath = path.join(repoRoot, "dist", "server.cjs");
const fakeAcpPath = path.join(here, "fake-acp.mjs");
const fakeUsagePath = path.join(here, "fake-usage.mjs");

const MODELS = "gemini-helium,gemini-4-hydrogen,gemini-4-neon,gemini-4-carbon,gemini-pro-orchestrator-neon,claude-sonnet-5.5";
const THROTTLE_2M =
  "RESOURCE_EXHAUSTED (code 429): You have exhausted your capacity on this model. Your quota will reset after 2m";

let dir: string;
let usageFile: string;
let modelLog: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tiered-"));
  usageFile = path.join(dir, "usage.txt");
  modelLog = path.join(dir, "models.log");
  setUsage(90, 80);
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

const isoIn = (ms: number) => new Date(Date.now() + ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const DAY = 24 * 3600 * 1000;

/** Weekly window resetting in ~6 days, five-hour window resetting in ~4 hours. */
function setUsage(weeklyPct: number, fivePct: number, weeklyResetMs = 6 * DAY, fiveResetMs = 4 * 3600 * 1000) {
  fs.writeFileSync(
    usageFile,
    [
      `Gemini Models\tWeekly Limit Remaining\t${weeklyPct}%\t${isoIn(weeklyResetMs)}`,
      `Gemini Models\tFive Hour Limit Remaining\t${fivePct}%\t${isoIn(fiveResetMs)}`,
      `Claude and GPT models\tWeekly Limit Remaining\t100%\t${isoIn(weeklyResetMs)}`,
      `Claude and GPT models\tFive Hour Limit Remaining\t100%\t${isoIn(fiveResetMs)}`,
    ].join("\n"),
  );
}

async function withClient<T>(extraEnv: Record<string, string>, fn: (c: Client) => Promise<T>): Promise<T> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  Object.assign(env, {
    AGY_SUBAGENT_ACP_CMD: JSON.stringify([process.execPath, fakeAcpPath]),
    AGY_SUBAGENT_USAGE_CMD: JSON.stringify([process.execPath, fakeUsagePath]),
    AGY_SUBAGENT_TIERS_FILE: path.join(dir, "missing-tiers.json"),
    FAKE_USAGE_FILE: usageFile,
    FAKE_ACP_MODELS: MODELS,
    FAKE_ACP_MODEL_LOG: modelLog,
    ...extraEnv,
  });
  const client = new Client({ name: "tiered-e2e", version: "0.1.0" });
  const transport = new StdioClientTransport({ command: process.execPath, args: [serverCjsPath], env, stderr: "pipe" });
  await client.connect(transport);
  try {
    return await fn(client);
  } finally {
    await client.close();
  }
}

type Body = Record<string, unknown>;
async function call(c: Client, args: Record<string, unknown>): Promise<{ isError: boolean; body: Body }> {
  const res = await c.callTool({ name: "agy_run", arguments: args });
  const content = res.content as Array<{ text: string }>;
  return { isError: res.isError === true, body: JSON.parse(content[0]!.text) as Body };
}
const promptsRun = (): string[] =>
  fs.existsSync(modelLog) ? fs.readFileSync(modelLog, "utf8").trim().split("\n").filter(Boolean) : [];

describe("tier selection by task type", () => {
  it("search runs the fast tier on helium/high", async () => {
    await withClient({}, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi", task_type: "search" });
      assert.equal(isError, false);
      assert.equal(body.model, "gemini-helium");
      assert.equal(body.thought_level, "high");
      assert.equal(body.tier, "fast");
      assert.deepEqual(body.models_tried, ["gemini-helium@high"]);
      assert.ok(Array.isArray(body.quota) && (body.quota as unknown[]).length === 2);
    });
  });

  it("code runs standard on neon/high and review runs deep on carbon/high", async () => {
    await withClient({}, async (c) => {
      const code = await call(c, { prompt: "hi" });
      assert.equal(code.body.model, "gemini-4-neon");
      assert.equal(code.body.thought_level, "high");
      assert.equal(code.body.tier, "standard");
      const review = await call(c, { prompt: "hi", task_type: "review" });
      assert.equal(review.body.model, "gemini-4-carbon");
      assert.equal(review.body.thought_level, "high");
      assert.equal(review.body.tier, "deep");
    });
  });

  it("an explicit tier overrides the task type", async () => {
    await withClient({}, async (c) => {
      const { body } = await call(c, { prompt: "hi", task_type: "review", tier: "fast" });
      assert.equal(body.tier, "fast");
      assert.equal(body.tier_requested, "fast");
      assert.equal(body.model, "gemini-helium");
    });
  });

  it("an explicit thought_level overrides the entry's level", async () => {
    await withClient({}, async (c) => {
      const { body } = await call(c, { prompt: "hi", task_type: "search", thought_level: "low" });
      assert.equal(body.model, "gemini-helium");
      assert.equal(body.thought_level, "low");
    });
  });

  it("rejects an unknown tier", async () => {
    await withClient({}, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi", tier: "huge" });
      assert.equal(isError, true);
      assert.equal(body.error_code, "invalid_request");
    });
  });
});

describe("pacing", () => {
  it("shifts code down to fast when weekly pace is low", async () => {
    setUsage(10, 80);
    await withClient({}, async (c) => {
      const { body } = await call(c, { prompt: "hi" });
      assert.equal(body.tier, "fast");
      assert.equal(body.tier_requested, "standard");
      assert.equal(body.model, "gemini-helium");
    });
  });

  it("stops at 5% or less without sending a prompt", async () => {
    setUsage(4, 80);
    await withClient({}, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi" });
      assert.equal(isError, true);
      assert.equal(body.error_code, "quota_low");
      assert.equal(body.window, "weekly");
      assert.match(String(body.reset), /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
      assert.match(String(body.hint), /reset/);
      assert.deepEqual(promptsRun(), []);
    });
  });

  it("no_pacing skips the stop and the shift", async () => {
    setUsage(4, 80);
    await withClient({}, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi", no_pacing: true });
      assert.equal(isError, false);
      assert.equal(body.model, "gemini-4-neon");
      assert.equal(body.tier, "standard");
    });
  });

  it("runs unpaced with a warning when usage is unavailable", async () => {
    await withClient({ AGY_SUBAGENT_USAGE_CMD: JSON.stringify(["/nonexistent/agy"]) }, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi" });
      assert.equal(isError, false);
      assert.equal(body.tier, "standard");
      assert.equal(body.quota, null);
      assert.ok((body.warnings as string[]).some((w) => /usage/.test(w)));
    });
  });
});

describe("throttle fallback", () => {
  it("moves to the next model in a fresh session on a long throttle", async () => {
    await withClient(
      { FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon", FAKE_ACP_THROTTLE_MSG: THROTTLE_2M },
      async (c) => {
        const { isError, body } = await call(c, { prompt: "hi" });
        assert.equal(isError, false);
        assert.equal(body.model, "gemini-helium");
        assert.equal(body.thought_level, "xhigh");
        assert.deepEqual(body.models_tried, ["gemini-4-neon@high", "gemini-helium@xhigh"]);
        const runs = promptsRun().map((l) => l.split("\t"));
        assert.equal(runs.length, 2);
        assert.notEqual(runs[0]![1], runs[1]![1]);
        assert.equal(runs[1]![1], body.session_id);
      },
    );
  });

  it("waits and retries the same model on a short throttle", async () => {
    await withClient(
      {
        FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon",
        FAKE_ACP_THROTTLE_MSG: "RESOURCE_EXHAUSTED (code 429): reset after 0s",
        FAKE_ACP_THROTTLE_ONCE: "1",
      },
      async (c) => {
        const { isError, body } = await call(c, { prompt: "hi" });
        assert.equal(isError, false);
        assert.equal(body.model, "gemini-4-neon");
        assert.deepEqual(body.models_tried, ["gemini-4-neon@high", "gemini-4-neon@high"]);
      },
    );
  });

  it("returns throttled with a reset when the whole chain is throttled", async () => {
    await withClient(
      {
        FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon,gemini-helium,gemini-4-hydrogen",
        FAKE_ACP_THROTTLE_MSG: THROTTLE_2M,
      },
      async (c) => {
        const { isError, body } = await call(c, { prompt: "hi" });
        assert.equal(isError, true);
        assert.equal(body.error_code, "throttled");
        assert.ok(body.reset);
        assert.equal((body.models_tried as string[]).length, 4);
      },
    );
  });

  it("returns quota_exhausted when a fresh usage read shows the pool is spent", async () => {
    // The cached read (90%) lets the run start; the throttle forces a fresh read that shows 2%.
    await withClient(
      { FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon", FAKE_ACP_THROTTLE_MSG: THROTTLE_2M },
      async (c) => {
        await call(c, { prompt: "warm the usage cache", task_type: "search" });
        setUsage(2, 80);
        const { isError, body } = await call(c, { prompt: "hi" });
        assert.equal(isError, true);
        assert.equal(body.error_code, "quota_exhausted");
        assert.equal(body.window, "weekly");
        assert.ok(body.reset);
      },
    );
  });

  it("keeps a follow-up's model and returns quota_exhausted with a reset on a throttle", async () => {
    await withClient({ FAKE_ACP_THROTTLE_MSG: THROTTLE_2M }, async (c) => {
      const first = await call(c, { prompt: "hi" });
      assert.equal(first.body.model, "gemini-4-neon");
      // [QUOTA_ERROR] makes the fake fail this prompt with FAKE_ACP_THROTTLE_MSG.
      const { isError, body } = await call(c, { prompt: "[QUOTA_ERROR]", session_id: first.body.session_id });
      assert.equal(isError, true);
      assert.equal(body.error_code, "quota_exhausted");
      assert.ok(body.reset);
      assert.equal(body.tier, "session");
      assert.deepEqual(promptsRun().map((l) => l.split("\t")[0]), ["gemini-4-neon@high", "gemini-4-neon@high"]);
    });
  });

  it("honours timeout_ms while waiting out a short throttle", async () => {
    await withClient(
      { FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon", FAKE_ACP_THROTTLE_MSG: "RESOURCE_EXHAUSTED: reset after 30s" },
      async (c) => {
        const start = Date.now();
        const { isError, body } = await call(c, { prompt: "hi", timeout_ms: 1000 });
        assert.equal(isError, true);
        assert.equal(body.error_code, "timeout");
        assert.ok(Date.now() - start < 5000);
      },
    );
  });
});

describe("pinned models", () => {
  it("runs the pinned model with no tier", async () => {
    await withClient({}, async (c) => {
      const { body } = await call(c, { prompt: "hi", model: "helium" });
      assert.equal(body.model, "gemini-helium");
      assert.equal(body.tier, "pinned");
    });
  });

  it("still stops at 5% for a pinned model", async () => {
    setUsage(4, 80);
    await withClient({}, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi", model: "helium" });
      assert.equal(isError, true);
      assert.equal(body.error_code, "quota_low");
    });
  });

  it("warns that tier is ignored with a pinned model", async () => {
    await withClient({}, async (c) => {
      const { body } = await call(c, { prompt: "hi", model: "helium", tier: "deep" });
      assert.equal(body.model, "gemini-helium");
      assert.ok((body.warnings as string[]).some((w) => /tier ignored/.test(w)));
    });
  });
});

describe("agy_quota", () => {
  const MODELS_CMD = JSON.stringify([
    process.execPath,
    "-e",
    "process.stdout.write('gemini-helium-high\\tGemini Helium (High)\\ngemini-helium-xhigh\\tGemini Helium (XHigh)\\ngemini-4-neon-high\\tGemini Neon (High)\\nclaude-opus-5-5-high\\tClaude\\n')",
  ]);
  async function quota(c: Client): Promise<Body> {
    const res = await c.callTool({ name: "agy_quota", arguments: {} });
    assert.notEqual(res.isError, true);
    return JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as Body;
  }

  it("falls back to agy models before any session and resolves chains from it", async () => {
    await withClient({ AGY_SUBAGENT_MODELS_CMD: MODELS_CMD }, async (c) => {
      const q = await quota(c);
      assert.equal(q.models_source, "agy models");
      assert.equal((q.chains as Record<string, string[]>).fast[0], "gemini-helium@high");
      assert.equal((q.quota as unknown[]).length, 2);
      assert.deepEqual(q.tiers_now, { search: "fast", code: "standard", review: "deep" });
      assert.ok((q.dead_patterns as Record<string, string[]>).deep?.includes("gemini-*-carbon-high"));
    });
  });

  it("uses the live ACP list after a run", async () => {
    await withClient({ AGY_SUBAGENT_MODELS_CMD: MODELS_CMD }, async (c) => {
      await call(c, { prompt: "hi" });
      const q = await quota(c);
      assert.equal(q.models_source, "acp");
      assert.deepEqual(q.dead_patterns, {});
      assert.ok(!(q.uncovered as string[]).some((m) => m.includes("orchestrator") || m.startsWith("claude")));
    });
  });

  it("shows the paced tier and the stop", async () => {
    setUsage(10, 80);
    await withClient({ AGY_SUBAGENT_MODELS_CMD: MODELS_CMD }, async (c) => {
      const q = await quota(c);
      assert.equal((q.tiers_now as Record<string, string>).code, "fast");
      assert.equal(q.stop, null);
    });
    setUsage(3, 80);
    await withClient({ AGY_SUBAGENT_MODELS_CMD: MODELS_CMD }, async (c) => {
      const q = await quota(c);
      assert.equal((q.stop as Record<string, string>).window, "weekly");
    });
  });

  it("reports no models and a warning when agy models fails", async () => {
    await withClient({ AGY_SUBAGENT_MODELS_CMD: JSON.stringify(["/nonexistent/agy"]) }, async (c) => {
      const q = await quota(c);
      assert.equal(q.models_source, "none");
      assert.ok((q.warnings as string[]).some((w) => /models/.test(w)));
    });
  });
});

describe("review fixes", () => {
  it("falls back on a stderr-only throttle while another call overlaps", async () => {
    await withClient(
      {
        FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon",
        FAKE_ACP_THROTTLE_MSG: THROTTLE_2M,
        FAKE_ACP_THROTTLE_STDERR: "1",
      },
      async (c) => {
        const slow = call(c, { prompt: "[SLOW:1500] hi", task_type: "search" });
        await new Promise((r) => setTimeout(r, 300));
        const { isError, body } = await call(c, { prompt: "hi" });
        await slow;
        assert.equal(isError, false, JSON.stringify(body));
        assert.equal(body.model, "gemini-helium");
        assert.deepEqual(body.models_tried, ["gemini-4-neon@high", "gemini-helium@xhigh"]);
      },
    );
  });

  it("skips chain entries whose level the model does not offer", async () => {
    const suffixed =
      "gemini-helium,gemini-helium-high,gemini-helium-xhigh,gemini-4-neon,gemini-4-neon-high,gemini-4-neon-xhigh," +
      "gemini-4-carbon,gemini-4-carbon-high,gemini-4-carbon-medium";
    await withClient({ FAKE_ACP_MODELS: suffixed }, async (c) => {
      const { isError, body } = await call(c, { prompt: "hi", task_type: "review", thought_level: "xhigh" });
      assert.equal(isError, false, JSON.stringify(body));
      assert.equal(body.model, "gemini-4-neon");
      assert.equal(body.thought_level, "xhigh");
    });
  });

  it("warns when a fallback follows an attempt that made tool calls", async () => {
    await withClient(
      {
        FAKE_ACP_THROTTLE_MODELS: "gemini-4-neon",
        FAKE_ACP_THROTTLE_MSG: THROTTLE_2M,
        FAKE_ACP_THROTTLE_AFTER_TOOL: "1",
      },
      async (c) => {
        const { isError, body } = await call(c, { prompt: "hi" });
        assert.equal(isError, false);
        assert.equal(body.model, "gemini-helium");
        assert.ok(
          (body.warnings as string[]).some((w) => /gemini-4-neon/.test(w) && /1 tool call/.test(w) && /partial/.test(w)),
          JSON.stringify(body.warnings),
        );
      },
    );
  });
});
