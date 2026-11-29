import { Effect, Schema } from "effect";
import { entryText } from "./entry-text.ts";
import { CliMessageError } from "./errors.ts";
import {
  ENV_NAME_PATTERN,
  MCP_NAME_PATTERN,
  PLACEHOLDER_PATTERN,
  type McpEntry,
  ociVersion,
} from "./mcp-entry.ts";
import { defaultEnvVarName, toEnvVarName } from "./mcp-inputs.ts";
import type {
  RegistryInput,
  RegistryPackage,
  RegistryRemote,
  RegistryServer,
  RegistryVariable,
} from "./registry.ts";

type Input = NonNullable<McpEntry["inputs"]>[number];
type Declare = (name: string, from: RegistryVariable) => void;
type Collected = ReturnType<typeof collectInputs>;

// Spec #37, User Story 11: a server offers packages and remotes; the curator keeps exactly one.
export type LaunchChoice =
  | { readonly kind: "package"; readonly package: RegistryPackage }
  | { readonly kind: "remote"; readonly remote: RegistryRemote };

// Spec #37, User Story 12: the first package wins, then the first remote.
export const launchChoices = (server: RegistryServer): ReadonlyArray<LaunchChoice> => [
  ...(server.packages ?? []).map((pkg) => ({ kind: "package" as const, package: pkg })),
  ...(server.remotes ?? []).map((remote) => ({ kind: "remote" as const, remote })),
];

// Spec #37, User Story 18: the default name is the part after the last "/".
export const defaultEntryName = (serverName: string) =>
  serverName.slice(serverName.lastIndexOf("/") + 1);

export const checkEntryName = (name: string) =>
  MCP_NAME_PATTERN.test(name)
    ? Effect.void
    : Effect.fail(
        new CliMessageError({
          message: `Invalid MCP server name "${name}": use letters, digits, '.', '_' and '-'.`,
        }),
      );

// ADR 0006: cargo has no runner and mcpb needs unpacking executables, so only these four are kept.
// shortcut: cargo, mcpb and unknown package types are rejected, store such a server by hand or choose a remote.
const SUPPORTED_PACKAGES: ReadonlyArray<string> = ["npm", "pypi", "nuget", "oci"];

const FORMATS: ReadonlyArray<string> = ["string", "number", "boolean", "filepath"];

class Unsupported extends Error {}

// ADR 0008: keep the declaration of an input, never a value; a secret `{var}` gets its default env var name.
const declaration = (
  entryName: string,
  kind: Input["kind"],
  name: string,
  from: RegistryVariable,
): Input => ({
  name,
  kind,
  // An empty description says nothing, so it counts as absent.
  ...(from.description ? { description: from.description } : {}),
  ...(from.isRequired ? { required: true } : {}),
  ...(from.isSecret ? { secret: true } : {}),
  ...(from.format !== undefined && FORMATS.includes(from.format)
    ? { format: from.format as NonNullable<Input["format"]> }
    : {}),
  // An empty default is kept so checkTexts rejects it: it cannot be stored, and dropping it would change the server.
  ...(!from.isSecret && from.default !== undefined ? { default: from.default } : {}),
  ...(from.choices?.length ? { choices: from.choices } : {}),
  ...(from.isSecret && kind === "variable" ? { env: defaultEnvVarName(entryName, name) } : {}),
  // The Agent keeps the real name as the key; only the reference needs a valid identifier.
  ...(kind === "env" && !ENV_NAME_PATTERN.test(name) ? { env: toEnvVarName(name) } : {}),
});

// A `{name}` the Registry never declared still needs an input, or it reaches the Agent as literal text.
// ADR 0008: a header value is where tokens go, so an input inferred there is secret and stays an env reference.
const declareUndeclared = (
  text: string,
  collected: Collected,
  declare: Declare,
  isSecret = false,
) => {
  for (const [, name] of text.matchAll(PLACEHOLDER_PATTERN))
    if (!collected.has(name!)) declare(name!, { isRequired: true, isSecret });
};

// ADR 0006: arguments become token lists; each `{var}` template stays and its variable becomes an input.
// shortcut: isRepeated arguments appear once, add more tokens in the Skillset file by hand.
const argumentTokens = (
  argument: RegistryInput,
  collected: Collected,
  declare: Declare,
): ReadonlyArray<string> => {
  const named = argument.type === "named";
  if (!named && argument.type !== "positional")
    throw new Unsupported(`Unsupported argument type "${argument.type}".`);
  if (named && !argument.name) throw new Unsupported("A named argument has no name.");
  let value = argument.value;
  if (value === undefined) {
    // A flag without a value is on only when the server needs it.
    if (named && argument.format === "boolean")
      return argument.isRequired || argument.default === "true" ? [argument.name!] : [];
    if (!argument.isRequired && argument.default === undefined) return [];
    const hint = named ? argument.name!.replace(/^-+/u, "") : argument.valueHint;
    if (!hint) throw new Unsupported("A positional argument has neither a value nor a hint.");
    declare(hint, argument);
    value = `{${hint}}`;
  } else {
    for (const [name, from] of Object.entries(argument.variables ?? {})) declare(name, from);
    declareUndeclared(value, collected, declare);
  }
  return named ? [argument.name!, value] : [value];
};

// ADR 0008: two declarations of one input merge conservatively, so a secret is never downgraded
// (and then keeps no default) and a required input stays required. An env declaration wins the
// kind and the other fields, or the Agent would never get the env var. Other fields: the first wins.
// shortcut: a clash between two arguments is merged silently, report it when it confuses curators.
const collectInputs = (entryName: string) => {
  const declared = new Map<string, { kind: Input["kind"]; from: RegistryVariable }>();
  const declare = (kind: Input["kind"]) => (name: string, from: RegistryVariable) => {
    const first = declared.get(name);
    if (first === undefined) return void declared.set(name, { kind, from });
    const [winner, other] =
      first.kind !== "env" && kind === "env" ? [{ kind, from }, first] : [first, { kind, from }];
    declared.set(name, {
      kind: winner.kind,
      from: {
        ...winner.from,
        isSecret: winner.from.isSecret || other.from.isSecret,
        isRequired: winner.from.isRequired || other.from.isRequired,
      },
    });
  };
  const inputs = () =>
    [...declared].map(([name, { kind, from }]) => declaration(entryName, kind, name, from));
  return { inputs, declare, has: (name: string) => declared.has(name) };
};

const withInputs = (inputs: ReadonlyArray<Input>) => (inputs.length > 0 ? { inputs } : {});

const unsupportedPackage = (pkg: RegistryPackage) => {
  if (!SUPPORTED_PACKAGES.includes(pkg.registryType))
    return `Package type "${pkg.registryType}" is not supported; choose a remote or a package of type ${SUPPORTED_PACKAGES.join(", ")}.`;
  if (pkg.transport !== undefined && pkg.transport.type !== "stdio")
    return `Package transport "${pkg.transport.type}" is not supported.`;
  return undefined;
};

const unsupportedRemote = (remote: RegistryRemote) => {
  if (remote.type !== "streamable-http" && remote.type !== "sse")
    return `Remote transport "${remote.type}" is not supported.`;
  if (!remote.url.startsWith("https://"))
    return `Remote URL ${remote.url} must start with https://.`;
  return undefined;
};

// Whether a launch choice can be snapshotted; -y takes the first one that can.
export const isSupported = (choice: LaunchChoice) =>
  (choice.kind === "package"
    ? unsupportedPackage(choice.package)
    : unsupportedRemote(choice.remote)) === undefined;

const packageEntry = (
  pkg: RegistryPackage,
  entryName: string,
): Pick<McpEntry, "launch" | "inputs"> => {
  const unsupported = unsupportedPackage(pkg);
  if (unsupported !== undefined) throw new Unsupported(unsupported);
  const version = pkg.version ?? (pkg.registryType === "oci" ? ociVersion(pkg.identifier) : "");
  if (!version || version === "latest")
    throw new Unsupported(`Package ${pkg.identifier} names no exact version.`);
  const collected = collectInputs(entryName);
  const { inputs, declare } = collected;
  const tokens = (arguments_: ReadonlyArray<RegistryInput> | null | undefined) =>
    (arguments_ ?? []).flatMap((argument) =>
      argumentTokens(argument, collected, declare("variable")),
    );
  const runtimeArguments = tokens(pkg.runtimeArguments);
  const packageArguments = tokens(pkg.packageArguments);
  for (const env of pkg.environmentVariables ?? []) {
    if (!env.name) throw new Unsupported("An environment variable has no name.");
    // shortcut: an env value with a {var} template is rejected, store such a server by hand.
    if (env.value !== undefined && new RegExp(PLACEHOLDER_PATTERN).test(env.value))
      throw new Unsupported(`Environment variable ${env.name} uses a templated value.`);
    declare("env")(
      env.name,
      env.value !== undefined && !env.isSecret ? { ...env, default: env.value } : env,
    );
    // A container sees only the variables docker is told to pass on.
    if (pkg.registryType === "oci") runtimeArguments.push("-e", env.name);
  }
  const built = inputs();
  const names = new Set<string>();
  for (const { name, kind, env } of built) {
    if (kind !== "env") continue;
    const reference = env ?? name;
    if (names.has(reference))
      throw new Unsupported(`Environment variables clash on the reference name ${reference}.`);
    names.add(reference);
  }
  // dnx takes its options after the package and the package's own arguments after "--".
  // https://github.com/modelcontextprotocol/registry/blob/main/docs/reference/server-json/generic-server-json.md
  const launchArguments =
    pkg.registryType === "nuget"
      ? ["--yes", ...(packageArguments.length > 0 ? ["--", ...packageArguments] : [])]
      : packageArguments;
  return {
    launch: {
      type: "package",
      registryType: pkg.registryType as "npm" | "pypi" | "nuget" | "oci",
      identifier: pkg.identifier,
      version,
      ...(pkg.runtimeHint ? { runtimeHint: pkg.runtimeHint } : {}),
      ...(runtimeArguments.length > 0 ? { runtimeArguments } : {}),
      ...(launchArguments.length > 0 ? { packageArguments: launchArguments } : {}),
      transport: "stdio",
    },
    ...withInputs(built),
  };
};

// A header without a value takes its value from an input named after the header.
const remoteEntry = (
  remote: RegistryRemote,
  entryName: string,
): Pick<McpEntry, "launch" | "inputs"> => {
  const unsupported = unsupportedRemote(remote);
  if (unsupported !== undefined) throw new Unsupported(unsupported);
  const collected = collectInputs(entryName);
  const { inputs, declare } = collected;
  const variable = declare("variable");
  for (const [name, from] of Object.entries(remote.variables ?? {})) variable(name, from);
  const headers = (remote.headers ?? []).map((header) => {
    if (!header.name) throw new Unsupported("A header has no name.");
    if (header.value === undefined) variable(header.name, header);
    else {
      for (const [name, from] of Object.entries(header.variables ?? {})) variable(name, from);
      declareUndeclared(header.value, collected, variable, true);
    }
    return { name: header.name, value: header.value ?? `{${header.name}}` };
  });
  declareUndeclared(remote.url, collected, variable);
  return {
    launch: {
      type: "remote",
      transport: remote.type as "streamable-http" | "sse",
      url: remote.url,
      ...(headers.length > 0 ? { headers } : {}),
    },
    ...withInputs(inputs()),
  };
};

const isEntryText = Schema.is(entryText);

// The Skillset file accepts only entryText, so say which Registry text it rejects before the write does.
const checkTexts = ({ launch, inputs }: McpEntry, server: string) => {
  const texts: Array<[string, string | undefined]> = [];
  if (launch.type === "package") {
    texts.push(["runtime hint", launch.runtimeHint]);
    for (const text of launch.runtimeArguments ?? []) texts.push(["runtime argument", text]);
    for (const text of launch.packageArguments ?? []) texts.push(["package argument", text]);
  } else if (launch.type === "remote") {
    texts.push(["URL", launch.url]);
    for (const { name, value } of launch.headers ?? []) texts.push([`header ${name}`, value]);
  }
  for (const input of inputs ?? []) {
    const at = `input ${input.name}`;
    texts.push([`${at} description`, input.description], [`${at} default`, input.default]);
    for (const choice of input.choices ?? []) texts.push([`${at} choice`, choice]);
  }
  for (const [field, text] of texts)
    if (text !== undefined && !isEntryText(text))
      throw new Unsupported(
        `Server ${server} has a ${field} that is empty or holds a control or bidirectional control character (a newline, for example).`,
      );
};

// Spec #37, Modules: a pure snapshot of one chosen launch option, plus the Registry origin.
export const snapshotRegistryEntry = (input: {
  readonly registry: string;
  readonly server: RegistryServer;
  readonly choice: LaunchChoice;
  readonly name: string;
}) =>
  Effect.try({
    try: (): McpEntry => {
      const entry: McpEntry = {
        name: input.name,
        ...(input.choice.kind === "remote"
          ? remoteEntry(input.choice.remote, input.name)
          : packageEntry(input.choice.package, input.name)),
        origin: {
          registry: input.registry,
          name: input.server.name,
          version: input.server.version,
        },
      };
      checkTexts(entry, input.server.name);
      return entry;
    },
    catch: (error) =>
      new CliMessageError({
        message: error instanceof Unsupported ? error.message : String(error),
      }),
  });
