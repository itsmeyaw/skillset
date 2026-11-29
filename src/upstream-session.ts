import { Console, Deferred, Effect, Scope } from "effect";
import { missingSkillsMessage, UpstreamError } from "./errors.ts";
import { parseSource } from "./source.ts";
import { type InstallChoices, type InstallOutcome, type UpstreamSession } from "./upstream.ts";

type Source = {
  readonly skills: ReadonlyArray<{ readonly name: string; readonly description: string }>;
};

export const withUpstreamSession = <Handle extends Source, A, E, R>(
  fetch: (remote: string, commit: string) => Effect.Effect<Handle, UpstreamError, Scope.Scope>,
  write: (
    source: Handle,
    names: ReadonlyArray<string>,
    choices: InstallChoices,
  ) => Effect.Effect<InstallOutcome, UpstreamError>,
  use: (session: UpstreamSession) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Effect.scope;
      // In-flight fetches are shared, so concurrent lookups of one remote clone it once.
      const cache = new Map<string, Deferred.Deferred<Handle, UpstreamError>>();
      const getScoped = Effect.fn("Upstream.source")(function* (remote: string, commit: string) {
        // `owner/repo` and `https://github.com/owner/repo` differ only by the `.git` suffix.
        const key = JSON.stringify([remote.replace(/\.git$/u, ""), commit]);
        const cached = cache.get(key);
        if (cached) return yield* Deferred.await(cached);
        const pending = Deferred.makeUnsafe<Handle, UpstreamError>();
        cache.set(key, pending);
        yield* fetch(remote, commit).pipe(
          // A failed fetch must not stay cached, or a retry would replay the error.
          Effect.onError(() =>
            Effect.sync(() => {
              if (cache.get(key) === pending) cache.delete(key);
            }),
          ),
          Deferred.into(pending),
        );
        return yield* Deferred.await(pending);
      });
      const get = (remote: string, commit: string) =>
        getScoped(remote, commit).pipe(Scope.provide(scope));
      const session: UpstreamSession = {
        list: (remote, commit) =>
          get(remote, commit).pipe(
            Effect.map((source) =>
              source.skills.map(({ name, description }) => ({ name, description })),
            ),
          ),
        install: Effect.fn("Upstream.install")(function* (skillEntries, choices) {
          const groups = new Map<
            string,
            { remote: string; commit: string; names: Array<string> }
          >();
          for (const skillEntry of skillEntries) {
            const parsed = parseSource(skillEntry.source);
            if ("error" in parsed) return yield* new UpstreamError({ message: parsed.error });
            const key = JSON.stringify([skillEntry.source, skillEntry.commit]);
            const group = groups.get(key) ?? {
              remote: parsed.remote,
              commit: skillEntry.commit,
              names: [],
            };
            group.names.push(skillEntry.name);
            groups.set(key, group);
          }
          if (groups.size > 0) yield* Console.log(`Fetching ${groups.size} source(s)…`);
          // skills CLI: clones run 4 at a time (DEFAULT_FETCH_CONCURRENCY).
          const checked = yield* Effect.forEach(
            groups.values(),
            Effect.fnUntraced(function* (group) {
              const source = yield* get(group.remote, group.commit);
              const missing = group.names.filter(
                (name) => !source.skills.some((skill) => skill.name === name),
              );
              if (missing.length > 0)
                return yield* new UpstreamError({
                  message: missingSkillsMessage(group.commit, missing),
                });
              return { source, names: group.names };
            }),
            { concurrency: 4 },
          );
          const installed: Array<InstallOutcome["installed"][number]> = [];
          const skipped: Array<InstallOutcome["skipped"][number]> = [];
          const failed: Array<InstallOutcome["failed"][number]> = [];
          for (const group of checked) {
            // A thrown write becomes a failed target, so earlier groups stay reported.
            const result = yield* write(group.source, group.names, choices).pipe(
              Effect.catchTag("UpstreamError", ({ message }) =>
                Effect.succeed<InstallOutcome>({
                  installed: [],
                  skipped: [],
                  failed: group.names.map((skill) => ({
                    skill,
                    agent: choices.agents?.join(", ") ?? "all",
                    message,
                  })),
                }),
              ),
            );
            installed.push(...result.installed.map(({ skill, agent }) => ({ skill, agent })));
            skipped.push(
              ...result.skipped.map(({ skill, agent, reason }) => ({ skill, agent, reason })),
            );
            failed.push(
              ...result.failed.map(({ skill, agent, message }) => ({ skill, agent, message })),
            );
            if (result.failed.length > 0) break;
          }
          return { installed, skipped, failed };
        }),
      };
      return yield* use(session);
    }),
  );
