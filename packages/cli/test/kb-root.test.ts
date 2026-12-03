import { describe, expect, it } from "vitest";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { makeTestLibrary, runCli } from "./helpers.js";

/**
 * Knowledge entries are private and live outside the repository, so the
 * CLI finds them through AWH_KB_ROOT. Without it, `knowledge/` beside the
 * library is the root, and a root that does not exist says how to point
 * the CLI at one instead of looking like an empty knowledge base.
 */

async function writeEntry(root: string, slug: string): Promise<void> {
  const topicDir = join(root, "rhythm");
  await mkdir(topicDir, { recursive: true });
  await writeFile(
    join(topicDir, `${slug}.md`),
    [
      "---",
      `slug: ${slug}`,
      "topic: rhythm",
      "tier: draft",
      "tags: []",
      "sources: []",
      "related: []",
      "---",
      "# Test entry",
      "",
      "## The rule",
      "Body.",
      "",
    ].join("\n"),
  );
}

describe("knowledge root", () => {
  it("reads entries from AWH_KB_ROOT, not from knowledge/ beside the library", async () => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      const privateRoot = join(dir, "private-kb");
      await writeEntry(privateRoot, "private-entry");
      await writeEntry(join(dir, "knowledge"), "sibling-entry");
      const result = await runCli(["kb", "list"], {
        AWH_LIBRARY: libraryRoot,
        AWH_KB_ROOT: privateRoot,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("private-entry");
      expect(result.stdout).not.toContain("sibling-entry");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("uses knowledge/ beside the library when AWH_KB_ROOT is unset", async () => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      await writeEntry(join(dir, "knowledge"), "sibling-entry");
      const result = await runCli(["kb", "list"], { AWH_LIBRARY: libraryRoot });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain("sibling-entry");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([["list"], ["topics"]])("kb %s names the missing root and AWH_KB_ROOT", async (sub) => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      const missing = join(dir, "nowhere");
      const result = await runCli(["kb", sub], {
        AWH_LIBRARY: libraryRoot,
        AWH_KB_ROOT: missing,
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toContain(`no knowledge base at ${missing}`);
      expect(result.stdout).toContain("AWH_KB_ROOT");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an existing but empty root is reported as empty, without the hint", async () => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      const empty = join(dir, "empty-kb");
      await mkdir(empty);
      const result = await runCli(["kb", "list"], { AWH_LIBRARY: libraryRoot, AWH_KB_ROOT: empty });
      expect(result.stdout).toContain("no matching knowledge entries");
      expect(result.stdout).not.toContain("AWH_KB_ROOT");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an unknown data style says the knowledge root is missing", async () => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      const missing = join(dir, "nowhere");
      const argv = ["-p", "9", "arp", "--prog", "i-VI", "--key", "A minor", "--style", "nope"];
      const result = await runCli([...argv, "track:0"], {
        AWH_LIBRARY: libraryRoot,
        AWH_KB_ROOT: missing,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unknown arp style "nope"/);
      expect(result.stderr).toContain(`no knowledge base at ${missing}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("an unknown data style in an existing root carries no root hint", async () => {
    const { dir, libraryRoot } = await makeTestLibrary("kb-root");
    try {
      const root = join(dir, "kb");
      await writeEntry(root, "unrelated");
      const argv = ["-p", "9", "arp", "--prog", "i-VI", "--key", "A minor", "--style", "nope"];
      const result = await runCli([...argv, "track:0"], {
        AWH_LIBRARY: libraryRoot,
        AWH_KB_ROOT: root,
      });
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(/unknown arp style "nope"/);
      expect(result.stderr).not.toContain("no knowledge base");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
