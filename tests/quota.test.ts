import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UsageReader, readTiersConfig } from "../src/quota.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = [process.execPath, path.join(here, "fake-usage.mjs")];
const USAGE = [
  "Gemini Models\tWeekly Limit Remaining\t93%\t2099-12-03T07:00:00Z",
  "Gemini Models\tFive Hour Limit Remaining\t80%\t2099-11-26T14:30:00Z",
  "Claude and GPT models\tWeekly Limit Remaining\t100%\t2099-12-03T07:00:00Z",
  "Claude and GPT models\tFive Hour Limit Remaining\t100%\t2099-11-26T14:30:00Z",
].join("\n");

let dir: string;
const saved = { ...process.env };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-"));
  fs.writeFileSync(path.join(dir, "usage.txt"), USAGE);
  process.env.FAKE_USAGE_FILE = path.join(dir, "usage.txt");
  process.env.FAKE_USAGE_COUNT_FILE = path.join(dir, "count");
});
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
  Object.assign(process.env, saved);
  fs.rmSync(dir, { recursive: true, force: true });
});
const spawns = () => {
  try {
    return fs.readFileSync(path.join(dir, "count"), "utf8").length;
  } catch {
    return 0;
  }
};

describe("UsageReader", () => {
  it("parses the windows from the usage command", async () => {
    const r = await new UsageReader({ cmd: FAKE }).read();
    assert.ok(r.windows);
    assert.equal(r.windows.length, 4);
  });

  it("caches within the ttl and refreshes when fresh is asked", async () => {
    const reader = new UsageReader({ cmd: FAKE });
    await reader.read();
    await reader.read();
    assert.equal(spawns(), 1);
    await reader.read(true);
    assert.equal(spawns(), 2);
  });

  it("re-reads after the ttl", async () => {
    let t = 0;
    const reader = new UsageReader({ cmd: FAKE, ttlMs: 1000, now: () => t });
    await reader.read();
    t = 1500;
    await reader.read();
    assert.equal(spawns(), 2);
  });

  it("returns a warning, not a hang, when the command hangs", async () => {
    process.env.FAKE_USAGE_HANG = "1";
    const start = Date.now();
    const r = await new UsageReader({ cmd: FAKE, timeoutMs: 500 }).read();
    assert.equal(r.windows, null);
    assert.match((r as { warning: string }).warning, /usage/);
    assert.ok(Date.now() - start < 2000);
  });

  it("returns a warning when the command is missing", async () => {
    const r = await new UsageReader({ cmd: ["/nonexistent/agy"] }).read();
    assert.equal(r.windows, null);
    assert.match((r as { warning: string }).warning, /usage/);
  });

  it("returns a warning when the command fails", async () => {
    process.env.FAKE_USAGE_EXIT = "2";
    const r = await new UsageReader({ cmd: FAKE }).read();
    assert.equal(r.windows, null);
  });

  it("returns a warning when no Gemini rows come back, and retries after the failure ttl", async () => {
    fs.writeFileSync(path.join(dir, "usage.txt"), "Claude and GPT models\tWeekly Limit Remaining\t100%\t2099-12-03T07:00:00Z\n");
    let t = 0;
    const reader = new UsageReader({ cmd: FAKE, failTtlMs: 1000, now: () => t });
    const r = await reader.read();
    assert.equal(r.windows, null);
    await reader.read();
    assert.equal(spawns(), 1);
    t = 1500;
    await reader.read();
    assert.equal(spawns(), 2);
  });

  it("takes its command from AGY_SUBAGENT_USAGE_CMD", async () => {
    process.env.AGY_SUBAGENT_USAGE_CMD = JSON.stringify(FAKE);
    const r = await new UsageReader().read();
    assert.equal(r.windows?.length, 4);
  });
});

describe("readTiersConfig", () => {
  it("uses defaults silently when the file is missing", () => {
    process.env.AGY_SUBAGENT_TIERS_FILE = path.join(dir, "missing.json");
    const r = readTiersConfig();
    assert.deepEqual(r.warnings, []);
    assert.deepEqual(r.config.exclude, ["orchestrator", "argon"]);
    assert.equal(r.path, path.join(dir, "missing.json"));
  });

  it("reads the user's file", () => {
    const f = path.join(dir, "tiers.json");
    fs.writeFileSync(f, '{"exclude":["neon"]}');
    process.env.AGY_SUBAGENT_TIERS_FILE = f;
    assert.deepEqual(readTiersConfig().config.exclude, ["neon"]);
  });

  it("defaults to ~/.config/agy-subagent/tiers.json", () => {
    delete process.env.AGY_SUBAGENT_TIERS_FILE;
    delete process.env.AGY_SUBAGENT_CFG_TIERS_FILE;
    assert.equal(readTiersConfig().path, path.join(os.homedir(), ".config", "agy-subagent", "tiers.json"));
  });
});

describe("UsageReader failure handling", () => {
  it("caches a failure briefly so a hung /usage costs one timeout, not one per call", async () => {
    process.env.FAKE_USAGE_HANG = "1";
    const reader = new UsageReader({ cmd: FAKE, timeoutMs: 300 });
    await reader.read();
    const start = Date.now();
    const r = await reader.read();
    assert.equal(r.windows, null);
    assert.ok(Date.now() - start < 100);
    assert.equal(spawns(), 1);
  });

  it("shares one in-flight read between concurrent callers", async () => {
    const reader = new UsageReader({ cmd: FAKE });
    const [a, b, c] = await Promise.all([reader.read(), reader.read(), reader.read(true)]);
    assert.equal(a.windows?.length, 4);
    assert.equal(b.windows?.length, 4);
    assert.equal(c.windows?.length, 4);
    assert.equal(spawns(), 1);
  });

  it("returns at once when the caller aborts", async () => {
    process.env.FAKE_USAGE_HANG = "1";
    const ac = new AbortController();
    const start = Date.now();
    setTimeout(() => ac.abort(), 100);
    const r = await new UsageReader({ cmd: FAKE, timeoutMs: 5000 }).read(false, ac.signal);
    assert.equal(r.windows, null);
    assert.ok(Date.now() - start < 1000);
  });
});
