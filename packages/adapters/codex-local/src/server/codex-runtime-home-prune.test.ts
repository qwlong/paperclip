import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pruneStaleCodexRuntimeHomes } from "./codex-runtime-home-prune.js";

const HOUR = 60 * 60 * 1000;
const NOW = Date.parse("2026-11-29T12:00:00Z");

function digest(seed: string): string {
  return seed.repeat(64).slice(0, 64);
}

let root: string;
let agentDir: string;

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), "codex-runtime-prune-"));
  agentDir = path.join(root, "skill-runtimes", "agent-1");
  await fs.mkdir(agentDir, { recursive: true });
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

async function setMtime(target: string, ms: number): Promise<void> {
  const seconds = ms / 1000;
  await fs.utimes(target, seconds, seconds);
}

async function makeHome(name: string, lastActivityMs: number): Promise<string> {
  const home = path.join(agentDir, name);
  await fs.mkdir(path.join(home, "sessions"), { recursive: true });
  await fs.writeFile(path.join(home, "logs_2.sqlite"), "x");
  await setMtime(path.join(home, "logs_2.sqlite"), lastActivityMs);
  await setMtime(path.join(home, "sessions"), lastActivityMs);
  await setMtime(home, lastActivityMs);
  return home;
}

async function exists(target: string): Promise<boolean> {
  return fs.lstat(target).then(() => true, () => false);
}

function prune(currentHome: string) {
  return pruneStaleCodexRuntimeHomes({ agentRuntimesDir: agentDir, currentHome, now: NOW });
}

describe("pruneStaleCodexRuntimeHomes", () => {
  it("keeps the current home, the most recently active other home, and removes older idle homes", async () => {
    const current = await makeHome(digest("a"), NOW - 100 * HOUR);
    const newestOther = await makeHome(digest("b"), NOW - 30 * HOUR);
    const older = await makeHome(digest("c"), NOW - 50 * HOUR);
    const oldest = await makeHome(digest("d"), NOW - 90 * HOUR);

    const removed = await prune(current);

    expect(await exists(current)).toBe(true);
    expect(await exists(newestOther)).toBe(true);
    expect(await exists(older)).toBe(false);
    expect(await exists(oldest)).toBe(false);
    expect(removed.sort()).toEqual([older, oldest].sort());
  });

  it("keeps every home active within the idle window, however many there are", async () => {
    const current = await makeHome(digest("a"), NOW);
    const recent = await Promise.all(
      ["b", "c", "d"].map((seed, index) => makeHome(digest(seed), NOW - (index + 1) * HOUR)),
    );

    expect(await prune(current)).toEqual([]);
    for (const home of recent) expect(await exists(home)).toBe(true);
  });

  it("treats a recently written top-level file as activity even when the directory mtime is old", async () => {
    const current = await makeHome(digest("a"), NOW);
    await makeHome(digest("b"), NOW - 40 * HOUR);
    const busy = await makeHome(digest("c"), NOW - 60 * HOUR);
    await setMtime(path.join(busy, "logs_2.sqlite"), NOW - HOUR);
    await setMtime(busy, NOW - 60 * HOUR);
    expect((await fs.stat(busy)).mtimeMs).toBeLessThan(NOW - 24 * HOUR);

    await prune(current);

    expect(await exists(busy)).toBe(true);
  });

  it("never touches entries that are not digest-named real directories", async () => {
    const current = await makeHome(digest("a"), NOW);
    await makeHome(digest("b"), NOW - 30 * HOUR);
    const outside = path.join(root, "outside-target");
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, "keep.txt"), "keep");
    const link = path.join(agentDir, digest("e"));
    await fs.symlink(outside, link);
    const strayDir = path.join(agentDir, "notes");
    await fs.mkdir(strayDir);
    const strayFile = path.join(agentDir, digest("f"));
    await fs.writeFile(strayFile, "not a home");
    for (const target of [link, strayDir, strayFile]) {
      await fs.lutimes(target, (NOW - 200 * HOUR) / 1000, (NOW - 200 * HOUR) / 1000);
    }

    await prune(current);

    expect(await exists(link)).toBe(true);
    expect(await exists(path.join(outside, "keep.txt"))).toBe(true);
    expect(await exists(strayDir)).toBe(true);
    expect(await exists(strayFile)).toBe(true);
  });

  it("returns nothing when the agent runtime directory does not exist", async () => {
    await expect(
      pruneStaleCodexRuntimeHomes({
        agentRuntimesDir: path.join(root, "missing"),
        currentHome: path.join(root, "missing", digest("a")),
        now: NOW,
      }),
    ).resolves.toEqual([]);
  });

  it("keeps removing the rest when one removal fails", async () => {
    const current = await makeHome(digest("a"), NOW);
    await makeHome(digest("b"), NOW - 30 * HOUR);
    const locked = await makeHome(digest("c"), NOW - 50 * HOUR);
    const removable = await makeHome(digest("d"), NOW - 60 * HOUR);
    await fs.chmod(locked, 0o500);
    await setMtime(locked, NOW - 50 * HOUR);

    try {
      const removed = await prune(current);
      expect(removed).toEqual([removable]);
      expect(await exists(removable)).toBe(false);
      expect(await exists(locked)).toBe(true);
    } finally {
      await fs.chmod(locked, 0o700);
    }
  });
});
