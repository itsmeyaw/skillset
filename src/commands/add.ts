import { Console, Effect, Option } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { prepareAddition } from "../addition.ts";
import { Expansion } from "../argv.ts";
import { AddError } from "../errors.ts";
import { chainFlag, chainInstall, installFlags, requireInstallForFlags } from "../install.ts";
import { makePinning } from "../pinning.ts";
import { makePrompter, type AddPrompter, type InstallPrompter } from "../prompts/prompter.ts";
import type { SkillEntry, Skillset } from "../skillset-file.ts";
import { openCommandSkillset } from "../skillset-store.ts";
import { Upstream } from "../upstream.ts";

// Issue #11: only the add command takes a Source.
// Spec #1, User Story 3: a Source can follow space-separated skill names.
const isSource = (value: string) => /[/:]/u.test(value);

const usage = "Usage: skillset skill add <source>";

// Spec #1, add: list skills without changing the Skillset when no selection is given.
export const add = Command.make(
  "add",
  {
    source: Argument.String("source").pipe(Argument.optional),
    selected: Flag.String("skill").pipe(
      Flag.withAlias("s"),
      Flag.annotate(Expansion, { positional: isSource }),
      Flag.atLeast(0),
    ),
    all: Flag.Boolean("all").pipe(Flag.withDefault(false)),
    list: Flag.Boolean("list").pipe(Flag.withAlias("l"), Flag.withDefault(false)),
    install: chainFlag,
    ...installFlags(isSource),
  },
  Effect.fn(function* ({ source, selected, all, list, install, agents, global, copy, yes }) {
    const upstream = yield* Upstream;
    return yield* upstream.withSession((session) =>
      Effect.gen(function* () {
        yield* requireInstallForFlags({ install, agents, global, copy });
        // ADR 0004: reject a Remote Skillset before prompting for a Source.
        const store = yield* openCommandSkillset({ missing: "create" });
        const prompter: AddPrompter & InstallPrompter = yield* makePrompter(yes);
        const askSource = Effect.filterOrFail(
          prompter.source(),
          (answer) => answer !== undefined,
          () => new AddError({ message: usage }),
        );
        let input = Option.isSome(source) ? source.value : yield* askSource;
        const pinning = yield* makePinning(session);
        let first = true;
        let pending: Skillset | undefined;
        let lastError: Effect.Error<ReturnType<typeof prepareAddition>> | undefined;
        const additions: Array<ReadonlyArray<SkillEntry>> = [];
        for (;;) {
          // -s/--all/-l describe the first Source only; later Sources are chosen interactively.
          const result = yield* prepareAddition(
            input,
            pending ?? store.skillset,
            pinning,
            prompter,
            first ? { selected, all, list } : { selected: [], all: false, list: false },
          ).pipe(Effect.result);
          first = false;
          // Interactive add recovery spec: only typed failures permit another Source.
          if (result._tag === "Failure") {
            lastError = result.failure;
          } else {
            const addition = result.success;
            if (addition._tag !== "Addition") break;
            pending = addition.skillset;
            additions.push(addition.added);
          }
          // Interactive add repeats Source selection until the user is done.
          if (
            !(yield* prompter.anotherSource(result._tag === "Failure" ? result.failure : undefined))
          )
            break;
          input = yield* askSource;
        }
        // Interactive add recovery spec: write successful rounds once, or fail with the last error.
        if (!pending && lastError) return yield* lastError;
        if (pending) {
          pending = yield* store.save(pending);
          for (const added of additions)
            yield* Console.log(
              `Added ${added.map((skillEntry) => skillEntry.name).join(", ")} to ${store.path}`,
            );
        }
        // ADR 0003: write additions before either chained or prompted full-Skillset installation.
        if (pending)
          yield* chainInstall(pending, { install, agents, global, copy }, prompter, session);
      }),
    );
  }),
).pipe(Command.withDescription("Add skills from a Source"));
