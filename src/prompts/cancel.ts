import { Console, Effect } from "effect";
import type { Prompt } from "effect/cli";

// Issue #11: quitting any prompt reports cancellation and exits with status 130.
export const cancelOnQuit = <A>(prompt: Prompt.Prompt<A>) =>
  prompt.pipe(
    Effect.catchTag("QuitError", () =>
      Effect.andThen(Console.error("Cancelled"), Effect.interrupt),
    ),
  );
