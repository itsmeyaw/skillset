import { Schema } from "effect";

// ECMA-48 §4.1: control characters can introduce terminal control functions.
// UAX #9: bidi controls (U+061C, U+200E-200F, U+202A-202E, U+2066-2069) can visually reorder a printed command.
export const entryText = Schema.String.check(
  Schema.isNonEmpty(),
  Schema.isPattern(/^[^\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+$/u, {
    // JSON Schema 2020-12 §6.4: use portable ranges for Unicode control and bidi control characters.
    toJsonSchema: () => ({
      not: {
        pattern:
          "[\\u0000-\\u001f\\u007f-\\u009f\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]",
      },
    }),
  }),
);
