import fs from "node:fs/promises";
import path from "node:path";

const RUNTIME_HOME_NAME_RE = /^[a-f0-9]{64}$/;
const DEFAULT_KEEP_RECENT = 1;
const DEFAULT_MIN_IDLE_MS = 24 * 60 * 60 * 1000;

export type PruneStaleCodexRuntimeHomesInput = {
  /** `<managed>/<skill|connector>-runtimes/<agentId>`: one agent's digest-named homes. */
  agentRuntimesDir: string;
  /** The home this run launches with; never removed. */
  currentHome: string;
  now?: number;
  /** How many other homes to keep, most recently active first. */
  keepRecent?: number;
  /** Homes active more recently than this may belong to a run still in flight. */
  minIdleMs?: number;
};

/** Newest mtime of the home and its top-level entries (codex keeps writing its sqlite files there). */
async function lastActivityMs(home: string, homeMtimeMs: number): Promise<number> {
  let latest = homeMtimeMs;
  const entries = await fs.readdir(home).catch(() => [] as string[]);
  for (const entry of entries) {
    const stat = await fs.lstat(path.join(home, entry)).catch(() => null);
    if (stat && stat.mtimeMs > latest) latest = stat.mtimeMs;
  }
  return latest;
}

/**
 * Remove an agent's superseded Codex runtime homes. Each change of authorized
 * skills, credential or config gives the agent a fresh digest-named home, so
 * without this the old ones accumulate forever (about 1 GB each).
 */
export async function pruneStaleCodexRuntimeHomes(input: PruneStaleCodexRuntimeHomesInput): Promise<string[]> {
  const now = input.now ?? Date.now();
  const keepRecent = input.keepRecent ?? DEFAULT_KEEP_RECENT;
  const minIdleMs = input.minIdleMs ?? DEFAULT_MIN_IDLE_MS;
  const currentHome = path.resolve(input.currentHome);

  const names = await fs.readdir(input.agentRuntimesDir).catch(() => [] as string[]);
  const candidates: Array<{ home: string; activityMs: number }> = [];
  for (const name of names) {
    if (!RUNTIME_HOME_NAME_RE.test(name)) continue;
    const home = path.resolve(input.agentRuntimesDir, name);
    if (home === currentHome) continue;
    const stat = await fs.lstat(home).catch(() => null);
    if (!stat?.isDirectory()) continue;
    candidates.push({ home, activityMs: await lastActivityMs(home, stat.mtimeMs) });
  }

  candidates.sort((a, b) => b.activityMs - a.activityMs);
  const removed: string[] = [];
  for (const { home, activityMs } of candidates.slice(keepRecent)) {
    if (now - activityMs < minIdleMs) continue;
    const ok = await fs.rm(home, { recursive: true, force: true }).then(() => true, () => false);
    if (ok) removed.push(home);
  }
  return removed;
}
