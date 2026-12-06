import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeGitFixture, runBin, withEnv } from "./harness.ts";

it("withEnv sets variables for the callback and restores them afterwards", async () => {
  process.env.HARNESS_KEPT = "before";
  delete process.env.HARNESS_NEW;
  await expect(
    withEnv({ HARNESS_KEPT: "during", HARNESS_NEW: "x" }, () => {
      expect(process.env.HARNESS_KEPT).toBe("during");
      throw new Error("boom");
    }),
  ).rejects.toThrow("boom");
  expect(process.env.HARNESS_KEPT).toBe("before");
  expect(process.env.HARNESS_NEW).toBeUndefined();
  delete process.env.HARNESS_KEPT;
});

it("makeGitFixture ignores the developer's global git config, hooks and templates", async () => {
  const home = await mkdtemp(join(tmpdir(), "skillset-harness-"));
  try {
    await mkdir(join(home, "template", "hooks"), { recursive: true });
    await writeFile(join(home, "template", "hooks", "pre-commit"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    await writeFile(
      join(home, "gitconfig"),
      `[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n[init]\n\ttemplateDir = ${join(home, "template")}\n`,
    );
    await withEnv({ GIT_CONFIG_GLOBAL: join(home, "gitconfig") }, async () => {
      const fixture = await makeGitFixture("skillset-harness-git-");
      try {
        fixture.git("init", "-q", "-b", "main", "work");
        await writeFile(join(fixture.cwd, "work", "file"), "x\n");
        fixture.git("-C", "work", "add", ".");
        fixture.git("-C", "work", "commit", "-qm", "first");
        expect(fixture.git("-C", "work", "rev-parse", "HEAD")).toMatch(/^[a-f0-9]{40}$/u);
      } finally {
        await fixture.remove();
      }
    });
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("runBin runs the CLI with a clean environment", async () => {
  const dir = await mkdtemp(join(tmpdir(), "skillset-harness-bin-"));
  try {
    const result = await withEnv({ SKILLSET_HOME: "/nonexistent-leak" }, () =>
      runBin(["list"], { cwd: dir, env: { SKILLSET_HOME: dir } }),
    );
    expect(result.status).toBe(1);
    expect(result.stderr).not.toContain("nonexistent-leak");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("runBin kills a hung process at its timeout", () => {
  const result = runBin(["--version"], { timeout: 1 });
  expect(result.status).toBeNull();
});
