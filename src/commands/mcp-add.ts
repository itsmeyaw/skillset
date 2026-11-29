import { Console, Effect, type Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { CliMessageError } from "../errors.ts";
import { chainFlag, chainInstall, installFlags, requireInstallForFlags } from "../install.ts";
import { ENV_NAME_PATTERN, HEADER_NAME_PATTERN, type McpEntry } from "../mcp-entry.ts";
import { checkEntryName } from "../mcp-snapshot.ts";
import { makePrompter, type Prompter, type RegistryPrompter } from "../prompts/prompter.ts";
import { snapshotFromRegistry } from "../registry-snapshot.ts";
import { addMcpEntry, openCommandSkillset } from "../skillset-store.ts";

const fail = (message: string) => Effect.fail(new CliMessageError({ message }));

// ADR 0008: --env and --header declare names; a value would be saved as a secret by accident.
const checkInputNames = (flag: string, names: ReadonlyArray<string>, pattern: RegExp) => {
  for (const name of names) {
    if (name.includes("="))
      return fail(
        `--${flag} takes a name, not NAME=value (got "${name}"); set the value in your environment.`,
      );
    if (!pattern.test(name)) return fail(`Invalid --${flag} name "${name}".`);
  }
  const duplicate = names.find((name, index) => names.indexOf(name) !== index);
  if (duplicate !== undefined) return fail(`Duplicate --${flag} name "${duplicate}".`);
  return Effect.void;
};

type Store = Effect.Success<ReturnType<typeof openCommandSkillset>>;

// ADR 0003: the Entry is written to the Skillset file before any install step starts.
const saveEntry = (store: Store, entry: McpEntry) =>
  Effect.gen(function* () {
    const saved = yield* store.save(yield* addMcpEntry(store.skillset, entry));
    yield* Console.log(`Added ${entry.name} to ${store.path}`);
    return saved;
  });

// Spec #37, User Stories 1-4, 11-13 and 16-18: add the snapshot of one Registry server version.
const addFromRegistry = (
  given: string | undefined,
  registry: string | undefined,
  entryName: string | undefined,
  prompter: RegistryPrompter,
) =>
  Effect.gen(function* () {
    const store = yield* openCommandSkillset({ missing: "create" });
    const entry = yield* snapshotFromRegistry({ registry, server: given, entryName }, prompter);
    return yield* saveEntry(store, entry);
  });

// Spec #37, User Stories 22-26: a manual server is a command or a URL plus declared input names.
export const mcpAdd = Command.make(
  "add",
  {
    name: Argument.String("name").pipe(Argument.optional),
    command: Argument.String("command").pipe(Argument.variadic()),
    url: Flag.String("url").pipe(Flag.optional),
    header: Flag.String("header").pipe(Flag.atLeast(0)),
    env: Flag.String("env").pipe(Flag.atLeast(0)),
    registry: Flag.String("registry").pipe(Flag.optional),
    entryName: Flag.String("name").pipe(Flag.optional),
    install: chainFlag,
    ...installFlags(),
  },
  Effect.fn(function* (options) {
    const { install, agents, global, copy, yes } = options;
    yield* requireInstallForFlags({ install, agents, global, copy });
    const prompter = yield* makePrompter(yes);
    const saved = yield* addEntry(options, prompter);
    yield* chainInstall(saved, { install, agents, global, copy }, prompter);
  }),
).pipe(Command.withDescription("Add an MCP server from a Registry or by hand"));

const addEntry = Effect.fn(function* (
  {
    name: given,
    command,
    url,
    header,
    env,
    registry,
    entryName,
  }: {
    readonly name: Option.Option<string>;
    readonly command: ReadonlyArray<string>;
    readonly url: Option.Option<string>;
    readonly header: ReadonlyArray<string>;
    readonly env: ReadonlyArray<string>;
    readonly registry: Option.Option<string>;
    readonly entryName: Option.Option<string>;
  },
  prompter: Prompter,
) {
  if (url._tag === "None" && command.length === 0) {
    if (header.length > 0 || env.length > 0)
      return yield* fail("--env and --header declare inputs of a manual server.");
    return yield* addFromRegistry(
      given._tag === "Some" ? given.value : undefined,
      registry._tag === "Some" ? registry.value : undefined,
      entryName._tag === "Some" ? entryName.value : undefined,
      prompter,
    );
  }
  if (given._tag === "None") return yield* fail("A manual server needs a name: mcp add <name> ...");
  const name = given.value;
  if (registry._tag === "Some" || entryName._tag === "Some")
    return yield* fail("--registry and --name apply to servers added from a Registry.");
  yield* checkEntryName(name);
  yield* checkInputNames("env", env, ENV_NAME_PATTERN);
  yield* checkInputNames("header", header, HEADER_NAME_PATTERN);
  if (url._tag === "Some" && command.length > 0)
    return yield* fail("Use either a command after -- or --url, not both.");
  if (url._tag === "None" && header.length > 0) return yield* fail("--header requires --url.");
  if (url._tag === "Some" && env.length > 0)
    return yield* fail("--env applies to a command server; a remote server takes --header.");
  if (url._tag === "Some" && !url.value.startsWith("https://"))
    return yield* fail("MCP server URLs must use HTTPS.");
  const inputs = [
    ...header.map((input) => ({
      name: input,
      kind: "variable" as const,
      required: true,
      secret: true,
    })),
    ...env.map((input) => ({ name: input, kind: "env" as const, required: true, secret: true })),
  ];
  const entry: McpEntry = {
    name,
    launch:
      url._tag === "Some"
        ? {
            type: "remote",
            transport: "streamable-http",
            url: url.value,
            ...(header.length > 0
              ? { headers: header.map((input) => ({ name: input, value: `{${input}}` })) }
              : {}),
          }
        : { type: "command", command: command[0]!, args: command.slice(1) },
    ...(inputs.length > 0 ? { inputs } : {}),
  };
  return yield* saveEntry(yield* openCommandSkillset({ missing: "create" }), entry);
});
