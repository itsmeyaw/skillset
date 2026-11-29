import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const script = join(import.meta.dirname, "..", "install.sh");

const runInstaller = (skillsetBody: string | null) => {
  const root = mkdtempSync(join(tmpdir(), "install-script-"));
  const fakeBin = join(root, "fakebin");
  const prefix = join(root, "prefix");
  mkdirSync(fakeBin);
  mkdirSync(join(prefix, "bin"), { recursive: true });
  const npm = join(fakeBin, "npm");
  writeFileSync(npm, `#!/bin/sh\n[ "$1" = prefix ] && echo "${prefix}"\nexit 0\n`);
  chmodSync(npm, 0o755);
  if (skillsetBody !== null) {
    const skillset = join(prefix, "bin", "skillset");
    writeFileSync(skillset, `#!/bin/sh\n${skillsetBody}\n`);
    chmodSync(skillset, 0o755);
  }
  return spawnSync("sh", [script], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH}`, SHELL: "/bin/bash" },
  });
};

describe("install.sh", () => {
  it("prints the installed version", () => {
    const result = runInstaller('echo "skillset 9.9.9"');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Installed: skillset 9.9.9");
  });

  it("fails when the installed binary is missing", () => {
    const result = runInstaller(null);
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("Installed:");
    expect(result.stderr).toContain("error:");
  });

  it("fails when the installed binary exits non-zero", () => {
    const result = runInstaller("echo boom >&2; exit 1");
    expect(result.status).not.toBe(0);
    expect(result.stdout).not.toContain("Installed:");
    expect(result.stderr).toContain("boom");
  });

  it("guards the bash completion hint so re-running it does not duplicate the block", () => {
    const result = runInstaller('echo "skillset 9.9.9"');
    expect(result.stdout).toContain(
      "grep -q '###-begin-skillset-completions-###' ~/.bashrc 2>/dev/null || skillset --completions bash >> ~/.bashrc",
    );
  });
});
