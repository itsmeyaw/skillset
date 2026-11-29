import { execFileSync, spawnSync } from "node:child_process";
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { NodeFileSystem, NodePath } from "@effect/platform-node";
import { Cause, Effect, FileSystem, Layer, Option, Queue, Runtime, Stdio, Terminal } from "effect";
import { ChildProcessSpawner } from "effect/process";
import { TestConsole } from "effect/testing";
import type { AgentInfo, InstallOptions, SkillSource } from "skills";
import { runArgv } from "../src/cli.ts";
import { UpstreamError } from "../src/errors.ts";
import { Upstream } from "../src/upstream.ts";
import { withUpstreamSession } from "../src/upstream-session.ts";

// Issue #11: fake Sources and listings expose the same skill descriptions.
const toSkill = (skill: string | { readonly name: string; readonly description: string }) =>
  typeof skill === "string" ? { name: skill, description: "" } : skill;

// Spec #1, install: the fake supports the standard default agents unless overridden.
const defaultAgents: ReadonlyArray<AgentInfo> = [
  {
    id: "universal",
    name: "Universal",
    projectSkillsDir: ".agents/skills",
    globalSkillsDir: null,
    universal: true,
  },
  {
    id: "claude-code",
    name: "Claude Code",
    projectSkillsDir: ".claude/skills",
    globalSkillsDir: null,
    universal: false,
  },
];

// Spec #1, Testing Decisions: the fake supplies Pins, available skills, and install failures.
export const fakeUpstream = (
  options: {
    readonly commits?: Readonly<Record<string, string | undefined>>;
    readonly commitLookups?: Array<string>;
    readonly calls?: Array<string>;
    readonly skills?: Readonly<
      Record<
        string,
        ReadonlyArray<string | { readonly name: string; readonly description: string }>
      >
    >;
    readonly failedInstalls?: ReadonlyArray<string>;
    readonly failedResults?: ReadonlyArray<string>;
    readonly skippedSkills?: ReadonlyArray<string>;
    readonly defaultInstallAgents?: ReadonlyArray<string>;
    readonly installCalls?: Array<string>;
    readonly installDir?: string;
    readonly disposalLog?: string;
    readonly detectedAgents?: ReadonlyArray<AgentInfo>;
    readonly supportedAgents?: ReadonlyArray<AgentInfo>;
  } = {},
) => {
  const disposed = new WeakSet<SkillSource>();
  const resolveFake = (remote: string, commit: string) => {
    options.calls?.push(`resolveSource ${remote} ${commit}`);
    const skills = options.skills?.[JSON.stringify([remote, commit])];
    if (skills === undefined) {
      return Effect.fail(
        new UpstreamError({ message: `Fake skills not configured for ${remote} at ${commit}` }),
      );
    }
    const handle: SkillSource = {
      source: { input: remote, type: "git", url: remote, commit },
      skills: skills.map(toSkill),
      dispose: async () => {
        disposed.add(handle);
        if (options.disposalLog !== undefined) {
          await appendFile(options.disposalLog, `${remote} ${commit}\n`);
        }
      },
    };
    return Effect.acquireRelease(Effect.succeed(handle), (handle) =>
      Effect.promise(() => handle.dispose()),
    );
  };
  const installFake = (source: SkillSource, installOptions: Omit<InstallOptions, "ref">) => {
    options.installCalls?.push(source.source.input);
    return disposed.has(source)
      ? Effect.fail(new UpstreamError({ message: "Fake source was disposed" }))
      : options.failedInstalls?.includes(source.source.input)
        ? Effect.fail(
            new UpstreamError({ message: `Fake install failed for ${source.source.input}` }),
          )
        : options.failedResults?.includes(source.source.input)
          ? Effect.succeed({
              source: source.source,
              installed: [],
              skipped: [],
              failed: [
                {
                  skill: installOptions.skills?.[0] ?? "fake",
                  agent: installOptions.agents?.[0] ?? "fake",
                  code: "SKILLS_INSTALL_FAILED" as const,
                  message: `Fake install failed for ${source.source.input}`,
                },
              ],
            })
          : Effect.promise(async () => {
              const agents = installOptions.agents ?? options.defaultInstallAgents ?? ["default"];
              const names = installOptions.skills ?? source.skills.map((skill) => skill.name);
              const skipped = agents.flatMap((agent) =>
                names
                  .filter((name) => options.skippedSkills?.includes(name))
                  .map((skill) => ({
                    skill,
                    agent,
                    reason: "missing-agent-directory" as const,
                  })),
              );
              const installed = agents.flatMap((agent) =>
                names
                  .filter((name) => !options.skippedSkills?.includes(name))
                  .map((skill) => ({
                    skill,
                    agent,
                    scope: installOptions.scope ?? "project",
                    mode:
                      installOptions.mode === "symlink" ? ("symlink" as const) : ("copy" as const),
                    path: skill,
                  })),
              );
              if (options.installDir !== undefined) {
                for (const agent of agents) {
                  const dir = join(options.installDir, installOptions.scope ?? "project", agent);
                  await mkdir(dir, { recursive: true });
                  for (const name of names.filter(
                    (name) => !options.skippedSkills?.includes(name),
                  )) {
                    await writeFile(
                      join(dir, name),
                      `${source.source.commit}:${installOptions.mode ?? "auto"}`,
                    );
                  }
                }
              }
              return { source: source.source, installed, skipped, failed: [] };
            });
  };
  const adapter = Upstream.of({
    withSession: (use) =>
      withUpstreamSession(
        resolveFake,
        (source, names, choices) => installFake(source, { ...choices, skills: names }),
        use,
      ),
    resolveRefs: (remote, refs) => {
      options.calls?.push("resolveRefs");
      options.commitLookups?.push(JSON.stringify([remote, refs[0] ?? null]));
      return Effect.succeed(
        refs.map((ref) => options.commits?.[JSON.stringify([remote, ref ?? null])]),
      );
    },
    detectAgents: () => Effect.succeed({ agents: options.detectedAgents ?? [] }),
    getSupportedAgents: Effect.succeed(options.supportedAgents ?? defaultAgents),
  });
  return Layer.succeed(Upstream, adapter);
};

export const key = (name: string, input?: string): Terminal.UserInput => ({
  input: Option.fromNullishOr(input),
  key: { name, ctrl: false, meta: false, shift: false },
});

// NodeTerminal: Esc and Ctrl+C close the input queue after earlier keys are consumed.
export const fakeTerminal = Effect.fn("fakeTerminal")(function* (
  keys: ReadonlyArray<Terminal.UserInput>,
  screen: Array<string>,
  columns = 80,
) {
  const input = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>();
  const quit = keys.findIndex(
    ({ key }) => key.name === "escape" || (key.ctrl && (key.name === "c" || key.name === "d")),
  );
  yield* Queue.offerAll(input, quit < 0 ? keys : keys.slice(0, quit));
  if (quit >= 0) yield* Queue.end(input);
  return Layer.succeed(
    Terminal.Terminal,
    Terminal.make({
      columns: Effect.succeed(columns),
      rows: Effect.succeed(24),
      size: Effect.die("unused"),
      readInput: Effect.succeed(input),
      readLine: Effect.die("unused"),
      display: (text) =>
        Effect.sync(() => {
          screen.push(text);
        }),
    }),
  );
});

export const runCli = Effect.fn("runCli")(function* (
  argv: ReadonlyArray<string>,
  options: {
    readonly keys?: ReadonlyArray<Terminal.UserInput>;
    readonly tty?: boolean;
    // Defaults to `tty`.
    readonly stdoutTty?: boolean;
    readonly upstream?: Parameters<typeof fakeUpstream>[0];
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly fetch?: typeof fetch;
    // Agent configuration roots; default to fresh temporary directories.
    readonly cwd?: string;
    readonly home?: string;
  } = {},
) {
  const screen: Array<string> = [];
  const makeDir = Effect.gen(function* () {
    return yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
  }).pipe(Effect.provide(NodeFileSystem.layer));
  const home = yield* makeDir;
  const paths = { cwd: options.cwd ?? (yield* makeDir), home: options.home ?? (yield* makeDir) };
  const terminal = yield* fakeTerminal(options.keys ?? [], screen);
  const services = Layer.mergeAll(
    NodeFileSystem.layer,
    NodePath.layer,
    Stdio.layerTest({
      stdinIsTerminal: Effect.succeed(options.tty ?? false),
      stdoutIsTerminal: Effect.succeed(options.stdoutTty ?? options.tty ?? false),
    }),
    terminal,
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("unused")),
    ),
    fakeUpstream(options.upstream),
  );
  const fetchRemote: typeof fetch =
    options.fetch ?? (() => Promise.reject(new Error("Unexpected fetch")));
  const exit = yield* runArgv(
    argv,
    options.env ?? { SKILLSET_HOME: home },
    fetchRemote,
    paths,
  ).pipe(Effect.provide(services), Effect.exit);
  let code = -1;
  Runtime.defaultTeardown(exit, (value) => {
    code = value;
  });
  return { code, out: yield* TestConsole.logLines, err: yield* TestConsole.errorLines, screen };
});

// Sets process.env variables (undefined deletes) and returns a function that restores them.
export const setEnv = (vars: Readonly<Record<string, string | undefined>>) => {
  const previous = Object.entries(vars).map(([name]) => [name, process.env[name]] as const);
  for (const [name, value] of Object.entries(vars)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  return () => {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
};

export const withEnv = async <A>(
  vars: Readonly<Record<string, string | undefined>>,
  use: () => A | Promise<A>,
) => {
  const restore = setEnv(vars);
  try {
    return await use();
  } finally {
    restore();
  }
};

// A temporary directory plus a git runner that ignores the developer's git config, hooks and
// templates, so commits are never signed, blocked or prompted for.
export const makeGitFixture = async (prefix: string) => {
  const cwd = await mkdtemp(join(tmpdir(), prefix));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const git = (...args: Array<string>) =>
    execFileSync(
      "git",
      [
        ...[
          "commit.gpgsign=false",
          "tag.gpgsign=false",
          "core.hooksPath=/dev/null",
          "init.templateDir=",
          "user.name=Test",
          "user.email=test@example.com",
        ].flatMap((setting) => ["-c", setting]),
        ...args,
      ],
      { cwd, env, encoding: "utf8" },
    ).trim();
  return { cwd, git, remove: () => rm(cwd, { recursive: true, force: true }) };
};

// Spawns the CLI with only PATH inherited, so the developer's HOME, XDG_* and SKILLSET_* never
// leak in. A hung process is killed at the timeout and reports a null status.
export const runBin = (
  argv: ReadonlyArray<string>,
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string>>;
    readonly timeout?: number;
  } = {},
) =>
  spawnSync(process.execPath, [fileURLToPath(new URL("../src/bin.ts", import.meta.url)), ...argv], {
    cwd: options.cwd,
    env: { PATH: process.env.PATH, ...options.env },
    encoding: "utf8",
    timeout: options.timeout ?? 30_000,
  });
