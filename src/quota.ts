// Side effects for pacing: running `agy --print /usage` (cached) and reading the tiers config file.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readSetting } from "./routing.js";
import { GEMINI_POOL, loadConfig, parseUsage, type TiersConfig, type Window } from "./tiers.js";

export type UsageRead = { windows: Window[] } | { windows: null; warning: string };

const DEFAULT_USAGE_CMD = ["agy", "--print", "/usage"];

/** Parse a JSON string-array command override; null when unset or malformed. */
export function parseCmdSetting(raw: string | undefined): string[] | null {
  if (!raw?.trim()) return null;
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string")) return v;
  } catch {
    // fall through
  }
  return null;
}

/** Run a command, collecting stdout; SIGKILL on timeout (agy ignores SIGTERM). */
export function runCapture(
  cmd: readonly string[],
  timeoutMs: number,
): Promise<{ ok: true; stdout: string } | { ok: false; reason: string }> {
  return new Promise((resolve) => {
    let settled = false;
    const done = (r: { ok: true; stdout: string } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    let child;
    try {
      child = spawn(cmd[0]!, cmd.slice(1), { stdio: ["ignore", "pipe", "ignore"] });
    } catch (err) {
      resolve({ ok: false, reason: (err as Error).message });
      return;
    }
    const chunks: Buffer[] = [];
    child.stdout!.on("data", (c: Buffer) => chunks.push(c));
    child.on("error", (err) => done({ ok: false, reason: err.message }));
    child.on("close", (code) => {
      if (code === 0) done({ ok: true, stdout: Buffer.concat(chunks).toString("utf8") });
      else done({ ok: false, reason: `exit ${code}` });
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      done({ ok: false, reason: `timed out after ${timeoutMs} ms` });
    }, timeoutMs);
    timer.unref();
  });
}

export class UsageReader {
  private readonly cmdOverride?: string[];
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly now: () => number;
  private readonly failTtlMs: number;
  private cache: { at: number; windows: Window[] } | null = null;
  private failed: { at: number; warning: string } | null = null;
  private inflight: Promise<UsageRead> | null = null;

  constructor(
    opts: { cmd?: string[]; timeoutMs?: number; ttlMs?: number; failTtlMs?: number; now?: () => number } = {},
  ) {
    this.cmdOverride = opts.cmd;
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.ttlMs = opts.ttlMs ?? 120_000;
    // A failed read is remembered briefly so a hung /usage costs one timeout, not one per call.
    this.failTtlMs = opts.failTtlMs ?? 60_000;
    this.now = opts.now ?? Date.now;
  }

  private cmd(): string[] {
    return this.cmdOverride ?? parseCmdSetting(readSetting("USAGE_CMD")) ?? DEFAULT_USAGE_CMD;
  }

  /** Gemini usage windows. Concurrent callers share one spawn; `signal` abandons the wait only. */
  async read(fresh = false, signal?: AbortSignal): Promise<UsageRead> {
    if (!fresh && this.cache && this.now() - this.cache.at < this.ttlMs) {
      return { windows: this.cache.windows };
    }
    if (!fresh && this.failed && this.now() - this.failed.at < this.failTtlMs) {
      return { windows: null, warning: this.failed.warning };
    }
    this.inflight ??= this.spawnRead().finally(() => {
      this.inflight = null;
    });
    if (!signal) return this.inflight;
    if (signal.aborted) return { windows: null, warning: "quota usage read cancelled" };
    return new Promise<UsageRead>((resolve) => {
      const onAbort = () => resolve({ windows: null, warning: "quota usage read cancelled" });
      signal.addEventListener("abort", onAbort, { once: true });
      this.inflight!.then((r) => {
        signal.removeEventListener("abort", onAbort);
        resolve(r);
      });
    });
  }

  private async spawnRead(): Promise<UsageRead> {
    const res = await runCapture(this.cmd(), this.timeoutMs);
    let out: UsageRead;
    if (!res.ok) {
      out = { windows: null, warning: `quota usage unavailable (${res.reason}); running unpaced` };
    } else {
      const windows = parseUsage(res.stdout);
      out = windows.some((w) => w.pool === GEMINI_POOL)
        ? { windows }
        : { windows: null, warning: "quota usage had no Gemini rows; running unpaced" };
    }
    if (out.windows) {
      this.cache = { at: this.now(), windows: out.windows };
      this.failed = null;
    } else {
      this.failed = { at: this.now(), warning: out.warning };
    }
    return out;
  }
}

export function tiersFilePath(): string {
  return (
    readSetting("TIERS_FILE")?.trim() ||
    path.join(os.homedir(), ".config", "agy-subagent", "tiers.json")
  );
}

/** Read the user's tiers.json merged over the defaults. Never writes it. */
export function readTiersConfig(): { config: TiersConfig; warnings: string[]; path: string } {
  const p = tiersFilePath();
  let text: string | null = null;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      return { ...loadConfig("", p), path: p };
    }
  }
  return { ...loadConfig(text, p), path: p };
}
