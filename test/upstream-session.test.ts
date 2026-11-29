import { Deferred, Effect } from "effect";
import { expect, it } from "vitest";
import { UpstreamError } from "../src/errors.ts";
import { withUpstreamSession } from "../src/upstream-session.ts";

it("fetches Sources concurrently", async () => {
  const commit = "a".repeat(40);
  const result = await Effect.runPromise(
    Effect.gen(function* () {
      const second = yield* Deferred.make<void>();
      return yield* withUpstreamSession(
        // A sequential fetch never starts the second Source, so the first would wait forever.
        (remote) =>
          Effect.gen(function* () {
            if (remote.includes("/one")) yield* Deferred.await(second);
            else yield* Deferred.succeed(second, undefined);
            return { skills: [{ name: remote.includes("/one") ? "a" : "b", description: "" }] };
          }),
        (_source, names) =>
          Effect.succeed({
            installed: names.map((skill) => ({ skill, agent: "x" })),
            skipped: [],
            failed: [],
          }),
        (session) =>
          session.install(
            [
              { name: "a", source: "owner/one", commit },
              { name: "b", source: "owner/two", commit },
            ],
            { scope: "project", mode: "copy" },
          ),
      );
    }).pipe(Effect.timeout("1 second")),
  );
  expect(result.installed.map(({ skill }) => skill)).toEqual(["a", "b"]);
});

it("fetches one clone for Source spellings of the same remote and commit", async () => {
  const commit = "a".repeat(40);
  let fetches = 0;
  await Effect.runPromise(
    withUpstreamSession(
      () =>
        Effect.gen(function* () {
          fetches += 1;
          yield* Effect.sleep("20 millis");
          return { skills: [{ name: "a", description: "" }] };
        }),
      () => Effect.succeed({ installed: [], skipped: [], failed: [] }),
      (session) =>
        session.install(
          [
            { name: "a", source: "owner/repo", commit },
            { name: "a", source: "owner/repo#main", commit },
            { name: "a", source: "https://github.com/owner/repo", commit },
          ],
          { scope: "project", mode: "copy" },
        ),
    ),
  );
  expect(fetches).toBe(1);
});

it("keeps earlier groups' results when a later write throws", async () => {
  const commit = "a".repeat(40);
  const result = await Effect.runPromise(
    withUpstreamSession(
      (remote) =>
        Effect.succeed({
          remote,
          skills: [{ name: remote.includes("/one") ? "a" : "b", description: "" }],
        }),
      (source, names) =>
        source.remote.includes("/two")
          ? Effect.fail(new UpstreamError({ message: "lock write failed" }))
          : Effect.succeed({
              installed: names.map((skill) => ({ skill, agent: "x" })),
              skipped: [],
              failed: [],
            }),
      (session) =>
        session.install(
          [
            { name: "a", source: "owner/one", commit },
            { name: "b", source: "owner/two", commit },
          ],
          { scope: "project", mode: "copy" },
        ),
    ),
  );
  expect(result.installed.map(({ skill }) => skill)).toEqual(["a"]);
  expect(result.failed.map(({ skill, message }) => ({ skill, message }))).toEqual([
    { skill: "b", message: "lock write failed" },
  ]);
});
