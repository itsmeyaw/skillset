import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { NodeServices } from "@effect/platform-node";
import { Effect, Layer } from "effect";
import { expect, it } from "vitest";
import { mcpAgents } from "../src/agents/mcp-agents.ts";
import { makePinning } from "../src/pinning.ts";
import { Upstream } from "../src/upstream.ts";
import { assertPin, selectRemoteCommit, UpstreamLive } from "../src/upstream-live.ts";
import { makeGitFixture, setEnv, withEnv } from "./harness.ts";

it("rejects a source whose resolved commit differs from its Pin", async () => {
  const commit = "a".repeat(40);
  const handle = { source: { commit: "b".repeat(40) } };
  const error = await Effect.runPromise(assertPin(handle, commit).pipe(Effect.flip));
  expect(error.message).toBe(`Source did not resolve to Pin ${commit}`);
  const missing = await Effect.runPromise(assertPin({ source: {} }, commit).pipe(Effect.flip));
  expect(missing.message).toBe(`Source did not resolve to Pin ${commit}`);
  expect(await Effect.runPromise(assertPin({ source: { commit } }, commit))).toEqual({
    source: { commit },
  });
});

it("selects the default branch commit from git ls-remote output", () => {
  const output = "0123456789abcdef0123456789abcdef01234567\tHEAD\n";
  expect(selectRemoteCommit(output)).toBe("0123456789abcdef0123456789abcdef01234567");
});

it("rejects the executable git ext transport", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "skillset-ext-"));
  try {
    const marker = join(cwd, "executed");
    const script = join(cwd, "remote-helper");
    await writeFile(script, `#!/bin/sh\nprintf ran > '${marker}'\n`, { mode: 0o755 });
    await withEnv({ GIT_ALLOW_PROTOCOL: "ext" }, async () => {
      const boundaryErrors = await Effect.runPromise(
        Upstream.use((upstream) =>
          upstream.withSession((session) =>
            Effect.all([
              upstream.resolveRefs(`ext::${script}`, [undefined]).pipe(Effect.flip),
              session.list(`ext::${script}`, "a".repeat(40)).pipe(Effect.flip),
            ]),
          ),
        ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
      );
      expect(boundaryErrors.map((error) => error.message)).toEqual([
        "Unsupported Git transport: ext",
        "Unsupported Git transport: ext",
      ]);
      const error = await Effect.runPromise(
        Upstream.use((upstream) =>
          upstream.withSession((session) =>
            Effect.gen(function* () {
              const pinning = yield* makePinning(session);
              return yield* pinning.resolve(`ext::${script}`).pipe(Effect.flip);
            }),
          ),
        ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
      );
      expect(error.message).toContain("Unsupported Git transport");
      const installError = await Effect.runPromise(
        Upstream.use((upstream) =>
          upstream.withSession((session) =>
            session
              .install([{ name: "example", source: `ext::${script}`, commit: "a".repeat(40) }], {
                scope: "project",
                mode: "copy",
              })
              .pipe(Effect.flip),
          ),
        ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
      );
      expect(installError.message).toContain("Unsupported Git transport");
      await expect(access(marker)).rejects.toThrow(/ENOENT/);
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

it("rejects other git remote helpers without running them", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "skillset-helper-"));
  const previousPath = process.env.PATH;
  try {
    const marker = join(cwd, "executed");
    await writeFile(join(cwd, "git-remote-helper"), `#!/bin/sh\nprintf ran > '${marker}'\n`, {
      mode: 0o755,
    });
    process.env.PATH = `${cwd}:${previousPath}`;
    const errors = await Effect.runPromise(
      Upstream.use((upstream) =>
        upstream.withSession((session) =>
          Effect.all([
            upstream.resolveRefs("helper::/tmp/x", [undefined]).pipe(Effect.flip),
            session.list("helper::/tmp/x", "a".repeat(40)).pipe(Effect.flip),
          ]),
        ),
      ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
    );
    expect(errors.map((error) => error.message)).toEqual([
      "Unsupported Git transport: helper",
      "Unsupported Git transport: helper",
    ]);
    await expect(access(marker)).rejects.toThrow(/ENOENT/);
  } finally {
    process.env.PATH = previousPath;
    await rm(cwd, { recursive: true, force: true });
  }
});

it("lists and installs a pinned source", async () => {
  const { cwd, git, remove } = await makeGitFixture("skillset-source-");
  try {
    git("init", "-q", "-b", "main", "repo");
    await mkdir(join(cwd, "repo", "skills", "example"), { recursive: true });
    await writeFile(
      join(cwd, "repo", "skills", "example", "SKILL.md"),
      "---\nname: example\ndescription: An example skill\n---\nPinned content.\n",
    );
    git("-C", "repo", "add", ".");
    git("-C", "repo", "commit", "-qm", "first");
    const commit = git("-C", "repo", "rev-parse", "HEAD");
    await writeFile(
      join(cwd, "repo", "skills", "example", "SKILL.md"),
      "---\nname: example\ndescription: An example skill\n---\nUnpinned content.\n",
    );
    git("-C", "repo", "commit", "-qam", "second");
    const source = pathToFileURL(join(cwd, "repo")).href;
    // git-config(1): rewrite the shorthand clone URL to a local repository without network access.
    await withEnv(
      {
        GIT_CONFIG_COUNT: "5",
        DISABLE_TELEMETRY: "1",
        GIT_CONFIG_KEY_0: `url.${source}.insteadOf`,
        GIT_CONFIG_VALUE_0: "https://github.com/local/repo.git",
        GIT_CONFIG_KEY_1: `url.${source}.insteadOf`,
        GIT_CONFIG_VALUE_1: "https://git.example.test/team/repo",
        GIT_CONFIG_KEY_2: `url.${source}.insteadOf`,
        GIT_CONFIG_VALUE_2: "https::https://git.example.test/team/repo",
        GIT_CONFIG_KEY_3: `url.${source}.insteadOf`,
        GIT_CONFIG_VALUE_3: "http::http://git.example.test/team/repo?token=keep",
        GIT_CONFIG_KEY_4: `url.${source}.insteadOf`,
        GIT_CONFIG_VALUE_4: "https::https://git.example.test/.well-known/agent-skills/index.json",
      },
      () =>
        Effect.runPromise(
          Upstream.use((upstream) =>
            upstream.withSession((session) =>
              Effect.gen(function* () {
                expect(
                  (yield* session.list(source, commit)).map(({ name, description }) => ({
                    name,
                    description,
                  })),
                ).toEqual([{ name: "example", description: "An example skill" }]);
                expect(
                  (yield* session.list("https://github.com/local/repo.git", commit)).map(
                    (skill) => skill.name,
                  ),
                ).toEqual(["example"]);
                // git-config(1): both remote spellings resolve to the local fixture without network access.
                expect(
                  (yield* upstream.resolveRefs("https://git.example.test/team/repo", [
                    undefined,
                  ]))[0],
                ).toBe(git("-C", "repo", "rev-parse", "HEAD"));
                expect(
                  (yield* session.list("https://git.example.test/team/repo", commit)).map(
                    (skill) => skill.name,
                  ),
                ).toEqual(["example"]);
                expect(
                  (yield* session.list("http://git.example.test/team/repo?token=keep", commit)).map(
                    (skill) => skill.name,
                  ),
                ).toEqual(["example"]);
                yield* upstream.withSession((session) =>
                  Effect.gen(function* () {
                    const rootError = yield* session
                      .install([{ name: "example", source: "https://git.example.test", commit }], {
                        scope: "project",
                        mode: "copy",
                      })
                      .pipe(Effect.flip);
                    expect(rootError.message).toMatch(/URLs cannot be pinned/);
                    const indexError = yield* session
                      .install(
                        [
                          {
                            name: "example",
                            source: "https://git.example.test/.well-known/agent-skills/index.json",
                            commit,
                          },
                        ],
                        { scope: "project", mode: "copy" },
                      )
                      .pipe(Effect.flip);
                    expect(indexError.message).toContain("Well-known URLs cannot be pinned");
                  }),
                );
                expect((yield* upstream.getSupportedAgents).map((agent) => agent.id)).toContain(
                  "universal",
                );
                expect((yield* upstream.detectAgents({ cwd })).agents).toBeInstanceOf(Array);
                const installed = yield* session.install(
                  [{ name: "example", source: "https://github.com/local/repo.git", commit }],
                  { cwd, agents: ["universal"], scope: "project", mode: "copy" },
                );
                expect(installed.failed).toEqual([]);
                const missing = yield* session.list(source, "f".repeat(40)).pipe(Effect.flip);
                expect(missing.message).not.toBe("");
              }),
            ),
          ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
        ),
    );
    expect(await readFile(join(cwd, ".agents/skills/example/SKILL.md"), "utf8")).toContain(
      "Pinned content.",
    );
    const lock = JSON.parse(await readFile(join(cwd, "skills-lock.json"), "utf8"));
    expect(lock.skills.example).toBeDefined();
  } finally {
    await remove();
  }
});

it("prefers the peeled commit over an annotated tag object", () => {
  const output = [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/tags/v1.0.0",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/tags/v1.0.0^{}",
    "cccccccccccccccccccccccccccccccccccccccc\trefs/heads/v1.0.0",
  ].join("\n");
  expect(selectRemoteCommit(output, "v1.0.0")).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
});

it("selects exact branch and lightweight tag refs from fixtures", () => {
  const output = [
    "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/other/main",
    "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\trefs/heads/main",
    "cccccccccccccccccccccccccccccccccccccccc\trefs/tags/v1.2.3",
    "not-a-sha\trefs/heads/broken",
  ].join("\n");
  expect(selectRemoteCommit(output, "main")).toBe("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  expect(selectRemoteCommit(output, "v1.2.3")).toBe("cccccccccccccccccccccccccccccccccccccccc");
  expect(selectRemoteCommit(output, "broken")).toBeUndefined();
  expect(selectRemoteCommit(output, "missing")).toBeUndefined();
});

it("looks up branches, tags and HEAD in a local bare git repository", async () => {
  const { cwd, git, remove } = await makeGitFixture("skillset-git-");
  try {
    git("init", "-q", "-b", "main", "work");
    await writeFile(join(cwd, "work", "file"), "test\n");
    git("-C", "work", "add", "file");
    git("-C", "work", "commit", "-qm", "first");
    const tagged = git("-C", "work", "rev-parse", "HEAD");
    git("-C", "work", "tag", "v1.0.0");
    git("-C", "work", "tag", "-a", "v2.0.0", "-m", "annotated");
    git("-C", "work", "tag", "feature");
    git("-C", "work", "branch", "feature/docs");
    git("-C", "work", "branch", "another/docs");
    await writeFile(join(cwd, "work", "file"), "second\n");
    git("-C", "work", "commit", "-qam", "second");
    const commit = git("-C", "work", "rev-parse", "HEAD");
    git("clone", "-q", "--bare", "work", "repo.git");
    const result = await Effect.runPromise(
      Upstream.use((upstream) =>
        Effect.all([
          upstream.resolveRefs(join(cwd, "repo.git"), [
            undefined,
            "main",
            "v1.0.0",
            "v2.0.0",
            "missing",
            "feature",
            "feature/docs",
            "feature/docs/skill",
            "another",
            "another/docs",
          ]),
        ]),
      ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
    );
    expect(result[0]).toEqual([
      commit,
      commit,
      tagged,
      tagged,
      undefined,
      tagged,
      tagged,
      undefined,
      undefined,
      tagged,
    ]);
  } finally {
    await remove();
  }
});

it("resolves a suffixless HTTP Git repository without changing its path", async () => {
  const { cwd, git, remove } = await makeGitFixture("skillset-http-");
  const restoreEnv = setEnv({ DISABLE_TELEMETRY: "1" });
  const paths: Array<string> = [];
  // git-http-backend(1): serve the local bare repository using the smart HTTP protocol.
  const server = createServer((request, response) => {
    const url = new URL(request.url!, "http://localhost");
    paths.push(url.pathname);
    const backend = spawn("git", ["http-backend"], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_PROJECT_ROOT: cwd,
        GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"],
        CONTENT_LENGTH: request.headers["content-length"],
      },
    });
    request.pipe(backend.stdin);
    let headers = Buffer.alloc(0);
    let started = false;
    backend.stdout.on("data", (chunk: Buffer) => {
      if (started) return void response.write(chunk);
      headers = Buffer.concat([headers, chunk]);
      const boundary = headers.indexOf("\r\n\r\n");
      if (boundary === -1) return;
      const fields = headers.subarray(0, boundary).toString().split("\r\n");
      const status = fields.find((field) => field.toLowerCase().startsWith("status:"));
      const contentType = fields.find((field) => field.toLowerCase().startsWith("content-type:"));
      response.writeHead(
        status ? Number(status.split(" ")[1]) : 200,
        contentType ? { "content-type": contentType.slice("content-type:".length).trim() } : {},
      );
      started = true;
      response.write(headers.subarray(boundary + 4));
    });
    backend.stdout.on("end", () => response.end());
    backend.stderr.resume();
  });
  try {
    git("init", "-q", "-b", "main", "work");
    await mkdir(join(cwd, "work", "skills", "example"), { recursive: true });
    await writeFile(
      join(cwd, "work", "skills", "example", "SKILL.md"),
      "---\nname: example\ndescription: An example skill\n---\nPinned content.\n",
    );
    git("-C", "work", "add", ".");
    git("-C", "work", "commit", "-qm", "first");
    git("clone", "-q", "--bare", "work", "repo");
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Missing HTTP address");
    const source = `http://127.0.0.1:${address.port}/repo`;
    await Effect.runPromise(
      Upstream.use((upstream) =>
        upstream.withSession((session) =>
          Effect.gen(function* () {
            const [commit] = yield* upstream.resolveRefs(source, [undefined]);
            if (commit === undefined) throw new Error("Missing commit");
            expect((yield* session.list(source, commit)).map((skill) => skill.name)).toEqual([
              "example",
            ]);
            const installed = yield* session.install([{ name: "example", source, commit }], {
              cwd,
              agents: ["universal"],
              scope: "project",
              mode: "copy",
            });
            expect(installed.failed).toEqual([]);
          }),
        ),
      ).pipe(Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer))),
    );
    expect(paths.some((path) => path === "/repo/info/refs")).toBe(true);
    expect(paths.every((path) => path.startsWith("/repo/"))).toBe(true);
    expect(await readFile(join(cwd, ".agents/skills/example/SKILL.md"), "utf8")).toContain(
      "Pinned content.",
    );
    const lock = JSON.parse(await readFile(join(cwd, "skills-lock.json"), "utf8"));
    expect(lock.skills.example.sourceUrl).toBe(`http::${source}`);
  } finally {
    restoreEnv();
    if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
    await remove();
  }
});

// ADR 0007: an MCP writer id is the id `skills` uses for the same Agent.
it("every MCP writer id is a supported skills Agent id", async () => {
  const supported = await Effect.runPromise(
    Upstream.use((upstream) => upstream.getSupportedAgents).pipe(
      Effect.provide(Layer.provide(UpstreamLive, NodeServices.layer)),
    ),
  );
  const ids = new Set(supported.map((agent) => agent.id));
  expect(mcpAgents.filter((agent) => !ids.has(agent.id)).map((agent) => agent.id)).toEqual([]);
});
