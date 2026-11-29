import { assert, it } from "@effect/vitest";
import { Effect } from "effect";
import { toLaunch } from "../src/agents/launch.ts";
import { resolveMcp } from "../src/mcp-inputs.ts";
import { launchChoices, snapshotRegistryEntry } from "../src/mcp-snapshot.ts";
import { packageArgv } from "../src/mcp-entry.ts";
import type { RegistryServer } from "../src/registry.ts";
import { OFFICIAL, githubServer } from "./registry-fixtures.ts";

const snapshot = (server: object, choice = 0, name = "srv") => {
  const registryServer = { name: "io.github.o/srv", version: "1.0.0", ...server } as RegistryServer;
  return snapshotRegistryEntry({
    registry: OFFICIAL,
    server: registryServer,
    choice: launchChoices(registryServer)[choice]!,
    name,
  });
};

const origin = { registry: OFFICIAL, name: "io.github.o/srv", version: "1.0.0" };
const stdio = { transport: { type: "stdio" } };

it.effect.each([
  {
    title: "pypi",
    pkg: { registryType: "pypi", identifier: "weather-mcp", version: "0.5.0", ...stdio },
    launch: {
      type: "package",
      registryType: "pypi",
      identifier: "weather-mcp",
      version: "0.5.0",
      transport: "stdio",
    },
  },
  {
    title: "pypi with a runtime hint and package arguments",
    pkg: {
      registryType: "pypi",
      identifier: "x",
      version: "1.0.0",
      runtimeHint: "uvx",
      packageArguments: [{ type: "positional", value: "mcp" }],
      ...stdio,
    },
    launch: {
      type: "package",
      registryType: "pypi",
      identifier: "x",
      version: "1.0.0",
      runtimeHint: "uvx",
      packageArguments: ["mcp"],
      transport: "stdio",
    },
  },
  {
    title: "nuget confirms the download and passes package arguments after --",
    pkg: {
      registryType: "nuget",
      identifier: "Knapcode.SampleMcpServer",
      version: "0.4.0-beta",
      packageArguments: [
        { type: "positional", value: "mcp" },
        { type: "positional", value: "start" },
      ],
      ...stdio,
    },
    launch: {
      type: "package",
      registryType: "nuget",
      identifier: "Knapcode.SampleMcpServer",
      version: "0.4.0-beta",
      packageArguments: ["--yes", "--", "mcp", "start"],
      transport: "stdio",
    },
  },
  {
    title: "nuget without package arguments",
    pkg: { registryType: "nuget", identifier: "A.B", version: "1.0.0", ...stdio },
    launch: {
      type: "package",
      registryType: "nuget",
      identifier: "A.B",
      version: "1.0.0",
      packageArguments: ["--yes"],
      transport: "stdio",
    },
  },
  {
    title: "oci takes its version from the tag",
    pkg: { registryType: "oci", identifier: "docker.io/mcp/fs:1.0.2", ...stdio },
    launch: {
      type: "package",
      registryType: "oci",
      identifier: "docker.io/mcp/fs:1.0.2",
      version: "1.0.2",
      transport: "stdio",
    },
  },
  {
    title: "oci takes its version from the digest",
    pkg: { registryType: "oci", identifier: "localhost:5000/fs@sha256:abc", ...stdio },
    launch: {
      type: "package",
      registryType: "oci",
      identifier: "localhost:5000/fs@sha256:abc",
      version: "sha256:abc",
      transport: "stdio",
    },
  },
])("snapshot of a $title package", ({ pkg, launch }) =>
  Effect.gen(function* () {
    const entry = yield* snapshot({ packages: [pkg] });
    assert.deepStrictEqual(entry, { name: "srv", launch, origin } as typeof entry);
  }),
);

it.effect("an oci package passes its environment variables on with -e and keeps the hint", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      packages: [
        {
          registryType: "oci",
          identifier: "docker.io/example/db:3.1.0",
          runtimeHint: "docker",
          runtimeArguments: [
            { type: "named", name: "--network", value: "host" },
            {
              type: "named",
              name: "-e",
              value: "DB_TYPE={db_type}",
              variables: { db_type: { choices: ["postgres", "mysql"], isRequired: true } },
            },
          ],
          packageArguments: [
            { type: "named", name: "--host", default: "localhost", isRequired: true },
          ],
          environmentVariables: [
            { name: "DB_PASSWORD", isRequired: true, isSecret: true },
            { name: "SSL_MODE", default: "prefer" },
          ],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(entry.launch, {
      type: "package",
      registryType: "oci",
      identifier: "docker.io/example/db:3.1.0",
      version: "3.1.0",
      runtimeHint: "docker",
      runtimeArguments: [
        "--network",
        "host",
        "-e",
        "DB_TYPE={db_type}",
        "-e",
        "DB_PASSWORD",
        "-e",
        "SSL_MODE",
      ],
      packageArguments: ["--host", "{host}"],
      transport: "stdio",
    });
    assert.deepStrictEqual(
      entry.inputs?.map((input) => input.name),
      ["db_type", "host", "DB_PASSWORD", "SSL_MODE"],
    );
  }),
);

it.effect("an env var whose name is not an identifier gets a valid reference name", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      packages: [
        {
          registryType: "oci",
          identifier: "docker.io/aliengiraffe/spotdb:0.1.0",
          environmentVariables: [
            { name: "X-API-Key", isRequired: true, isSecret: true },
            { name: "9lives", isRequired: true },
            { name: "LOG_LEVEL", default: "info" },
          ],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(
      entry.inputs?.map(({ name, env }) => [name, env]),
      [
        ["X-API-Key", "X_API_KEY"],
        ["9lives", "_9LIVES"],
        ["LOG_LEVEL", undefined],
      ],
    );
    assert.deepStrictEqual(entry.launch.type === "package" && entry.launch.runtimeArguments, [
      "-e",
      "X-API-Key",
      "-e",
      "9lives",
      "-e",
      "LOG_LEVEL",
    ]);
  }),
);

it.effect("env vars that map to one reference name are rejected", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      snapshot({
        packages: [
          {
            registryType: "npm",
            identifier: "x",
            version: "1.0.0",
            environmentVariables: [{ name: "X-KEY" }, { name: "X_KEY" }],
            ...stdio,
          },
        ],
      }),
    );
    assert.include(error.message, "X_KEY");
  }),
);

it.effect.each([
  { type: "cargo", identifier: "widget-mcp", version: "0.3.0" },
  { type: "mcpb", identifier: "https://example.com/x.mcpb" },
  { type: "docker-compose", identifier: "x", version: "1" },
])("a $type package is rejected naming the alternatives", ({ type, identifier, version }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      snapshot({ packages: [{ registryType: type, identifier, version, ...stdio }] }),
    );
    assert.strictEqual(
      error.message,
      `Package type "${type}" is not supported; choose a remote or a package of type npm, pypi, nuget, oci.`,
    );
  }),
);

it.effect.each([
  { identifier: "docker.io/mcp/fs" },
  { identifier: "docker.io/mcp/fs:latest" },
  { identifier: "localhost:5000/fs" },
])("an oci package without an exact tag ($identifier) is rejected", ({ identifier }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      snapshot({ packages: [{ registryType: "oci", identifier, ...stdio }] }),
    );
    assert.include(error.message, "names no exact version");
  }),
);

it.effect("a remote keeps its URL template, variables and header declarations", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot(
      {
        remotes: [
          {
            type: "sse",
            url: "https://{tenant}.example.com/sse",
            variables: { tenant: { description: "Tenant", isRequired: true } },
            headers: [
              {
                name: "X-API-Key",
                description: "Key",
                isRequired: true,
                isSecret: true,
              },
              { name: "X-Region", default: "us", choices: ["us", "eu"] },
              {
                name: "Authorization",
                value: "Bearer {token}",
                variables: { token: { isSecret: true } },
              },
              { name: "X-Client", value: "skillset" },
            ],
          },
        ],
      },
      0,
      "my-srv",
    );
    assert.deepStrictEqual(entry, {
      name: "my-srv",
      launch: {
        type: "remote",
        transport: "sse",
        url: "https://{tenant}.example.com/sse",
        headers: [
          { name: "X-API-Key", value: "{X-API-Key}" },
          { name: "X-Region", value: "{X-Region}" },
          { name: "Authorization", value: "Bearer {token}" },
          { name: "X-Client", value: "skillset" },
        ],
      },
      inputs: [
        { name: "tenant", kind: "variable", description: "Tenant", required: true },
        {
          name: "X-API-Key",
          kind: "variable",
          description: "Key",
          required: true,
          secret: true,
          env: "MY_SRV_X_API_KEY",
        },
        { name: "X-Region", kind: "variable", default: "us", choices: ["us", "eu"] },
        { name: "token", kind: "variable", secret: true, env: "MY_SRV_TOKEN" },
      ],
      origin,
    });
  }),
);

it.effect.each([
  { url: "http://example.com/mcp", message: "must start with https://" },
  { url: "{base}/mcp", message: "must start with https://" },
])("a remote at $url is rejected", ({ url, message }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(snapshot({ remotes: [{ type: "streamable-http", url }] }));
    assert.include(error.message, message);
  }),
);

it.effect("an unknown remote transport is rejected", () =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(
      snapshot({ remotes: [{ type: "websocket", url: "https://example.com" }] }),
    );
    assert.include(error.message, 'Remote transport "websocket" is not supported');
  }),
);

it.effect("the GitHub server gives the expected Entry for each choice", () =>
  Effect.gen(function* () {
    const server = { ...githubServer } as unknown as RegistryServer;
    const choices = launchChoices(server);
    assert.deepStrictEqual(
      choices.map(({ kind }) => kind),
      ["package", "remote"],
    );
    const origin = { registry: OFFICIAL, name: githubServer.name, version: "2.2.0" };
    const run = (choice: (typeof choices)[number]) =>
      snapshotRegistryEntry({ registry: OFFICIAL, server, choice, name: "github" });
    assert.deepStrictEqual(yield* run(choices[0]!), {
      name: "github",
      launch: {
        type: "package",
        registryType: "oci",
        identifier: "ghcr.io/github/github-mcp-server:2.2.0",
        version: "2.2.0",
        runtimeArguments: [
          "-p",
          "127.0.0.1:8085:8085",
          "-e",
          "GITHUB_OAUTH_CALLBACK_PORT=8085",
          "-e",
          "GITHUB_PERSONAL_ACCESS_TOKEN={token}",
        ],
        transport: "stdio",
      },
      inputs: [
        { name: "token", kind: "variable", format: "string", secret: true, env: "GITHUB_TOKEN" },
      ],
      origin,
    });
    assert.deepStrictEqual(yield* run(choices[1]!), {
      name: "github",
      launch: {
        type: "remote",
        transport: "streamable-http",
        url: "https://api.githubcopilot.com/mcp/",
        headers: [{ name: "Authorization", value: "{Authorization}" }],
      },
      inputs: [
        {
          name: "Authorization",
          kind: "variable",
          description: "Authorization header with authentication token (PAT or App token)",
          secret: true,
          env: "GITHUB_AUTHORIZATION",
        },
      ],
      origin,
    });
  }),
);

it.effect.each([
  {
    title: "docker hint keeps run -i --rm",
    pkg: { registryType: "oci", identifier: "h/i:1", runtimeHint: "docker", ...stdio },
    argv: ["docker", "run", "-i", "--rm", "h/i:1"],
  },
  {
    title: "an oci identifier without a tag is pinned to the reviewed version",
    pkg: { registryType: "oci", identifier: "h/i", version: "1.0.2", ...stdio },
    argv: ["docker", "run", "-i", "--rm", "h/i:1.0.2"],
  },
  {
    title: "an oci identifier without a digest is pinned to the reviewed digest",
    pkg: { registryType: "oci", identifier: "localhost:5000/i", version: "sha256:abc", ...stdio },
    argv: ["docker", "run", "-i", "--rm", "localhost:5000/i@sha256:abc"],
  },
  {
    title: "an oci identifier with a tag runs at the reviewed version",
    pkg: {
      registryType: "oci",
      identifier: "localhost:5000/h/i:latest",
      version: "1.0.2",
      ...stdio,
    },
    argv: ["docker", "run", "-i", "--rm", "localhost:5000/h/i:1.0.2"],
  },
  {
    title: "an oci identifier with a digest runs at the reviewed version",
    pkg: { registryType: "oci", identifier: "h/i@sha256:abc", version: "1.0.2", ...stdio },
    argv: ["docker", "run", "-i", "--rm", "h/i:1.0.2"],
  },
  {
    title: "pypi runs through uvx",
    pkg: { registryType: "pypi", identifier: "p", version: "2.0", ...stdio },
    argv: ["uvx", "p==2.0"],
  },
  {
    title: "nuget runs through dnx with --yes",
    pkg: { registryType: "nuget", identifier: "N", version: "1.0.0", ...stdio },
    argv: ["dnx", "N@1.0.0", "--yes"],
  },
])("launch command: $title", ({ pkg, argv }) =>
  Effect.gen(function* () {
    const { launch } = yield* snapshot({ packages: [pkg] });
    assert.strictEqual(launch.type, "package");
    if (launch.type === "package") assert.deepStrictEqual(packageArgv(launch), argv);
  }),
);

it.effect("an env var and an argument variable of one name stay one env input", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      packages: [
        {
          registryType: "npm",
          identifier: "x",
          version: "1.0.0",
          packageArguments: [{ type: "positional", valueHint: "FOO", isRequired: true }],
          environmentVariables: [{ name: "FOO", isRequired: true, isSecret: true }],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(
      entry.inputs?.map(({ name, kind }) => [name, kind]),
      [["FOO", "env"]],
    );
    const launch = toLaunch(resolveMcp(entry), (name) => `$${name}`);
    assert.deepStrictEqual(launch.type === "stdio" && launch.env, { FOO: "$FOO" });
    assert.deepStrictEqual(launch.type === "stdio" && launch.args, ["x@1.0.0", "$FOO"]);
  }),
);

it.effect("an env var declared after an argument variable keeps its fixed default", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      packages: [
        {
          registryType: "npm",
          identifier: "x",
          version: "1.0.0",
          packageArguments: [{ type: "positional", valueHint: "MODE", isRequired: true }],
          environmentVariables: [{ name: "MODE", value: "fast" }],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(entry.inputs, [
      { name: "MODE", kind: "env", required: true, default: "fast" },
    ]);
  }),
);

it.effect("a placeholder the Registry did not declare becomes a required input", () =>
  Effect.gen(function* () {
    const pkg = yield* snapshot({
      packages: [
        {
          registryType: "npm",
          identifier: "x",
          version: "1.0.0",
          packageArguments: [
            { type: "named", name: "--region", value: "{region}" },
            { type: "positional", value: "{root}/{declared}", variables: { declared: {} } },
            { type: "positional", value: '{"json":1}' },
          ],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(pkg.inputs, [
      { name: "region", kind: "variable", required: true },
      { name: "declared", kind: "variable" },
      { name: "root", kind: "variable", required: true },
    ]);
    const remote = yield* snapshot({
      remotes: [
        {
          type: "sse",
          url: "https://example.com/{tenant}",
          headers: [{ name: "Authorization", value: "Bearer {token}" }],
        },
      ],
    });
    assert.deepStrictEqual(
      remote.inputs?.map(({ name, required }) => [name, required]),
      [
        ["token", true],
        ["tenant", true],
      ],
    );
  }),
);

it.effect("an undeclared placeholder in a header value is a secret input, never a literal", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      remotes: [
        {
          type: "sse",
          url: "https://example.com/{tenant}",
          headers: [{ name: "Authorization", value: "Bearer {token}" }],
        },
      ],
    });
    assert.deepStrictEqual(entry.inputs, [
      { name: "token", kind: "variable", required: true, secret: true, env: "SRV_TOKEN" },
      { name: "tenant", kind: "variable", required: true },
    ]);
    const launch = toLaunch(resolveMcp(entry), (name) => `$${name}`);
    assert.deepStrictEqual(launch.type === "remote" && launch.headers, {
      Authorization: "Bearer $SRV_TOKEN",
    });
  }),
);

it.effect("a placeholder name is anything launch can fill, such as {scope/name}", () =>
  Effect.gen(function* () {
    const entry = yield* snapshot({
      packages: [
        {
          registryType: "npm",
          identifier: "x",
          version: "1.0.0",
          packageArguments: [
            { type: "positional", value: "{scope/name}" },
            { type: "positional", value: '{"json": 1}' },
          ],
          ...stdio,
        },
      ],
    });
    assert.deepStrictEqual(entry.inputs, [
      { name: "scope/name", kind: "variable", required: true },
    ]);
    const launch = toLaunch(resolveMcp(entry, { "scope/name": "v" }), (name) => `$${name}`);
    assert.deepStrictEqual(launch.type === "stdio" && launch.args, ["x@1.0.0", "v", '{"json": 1}']);
  }),
);

const npm = { registryType: "npm", identifier: "x", version: "1.0.0", ...stdio };

it.effect.each([
  {
    title: "a multi-line description",
    server: {
      packages: [
        {
          ...npm,
          environmentVariables: [{ name: "K", description: "one\ntwo", isRequired: true }],
        },
      ],
    },
    field: "input K description",
  },
  {
    title: "a newline in a default",
    server: {
      packages: [{ ...npm, packageArguments: [{ type: "named", name: "--m", default: "a\nb" }] }],
    },
    field: "input m default",
  },
  {
    title: "an empty choice",
    server: {
      packages: [
        { ...npm, environmentVariables: [{ name: "K", choices: ["a", ""], isRequired: true }] },
      ],
    },
    field: "input K choice",
  },
  {
    title: "an empty default",
    server: {
      packages: [{ ...npm, packageArguments: [{ type: "named", name: "--m", default: "" }] }],
    },
    field: "input m default",
  },
  {
    title: "an empty environment variable value",
    server: { packages: [{ ...npm, environmentVariables: [{ name: "K", value: "" }] }] },
    field: "input K default",
  },
  {
    title: "a tab in an argument value",
    server: { packages: [{ ...npm, packageArguments: [{ type: "positional", value: "a\tb" }] }] },
    field: "package argument",
  },
  {
    title: "an empty header value",
    server: {
      remotes: [{ type: "sse", url: "https://e.com", headers: [{ name: "X", value: "" }] }],
    },
    field: "header X",
  },
])("snapshot rejects $title naming the field", ({ server, field }) =>
  Effect.gen(function* () {
    const error = yield* Effect.flip(snapshot(server));
    assert.include(error.message, "Server io.github.o/srv");
    assert.include(error.message, field);
  }),
);
