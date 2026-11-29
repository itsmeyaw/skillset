import { join } from "node:path";
import type { Env } from "../user-skillset.ts";

// %APPDATA% on Windows, else $XDG_CONFIG_HOME, else ~/.config; an empty variable counts as unset.
export const configHome = (home: string, platform: string, env: Env) =>
  platform === "win32"
    ? env.APPDATA || join(home, "AppData", "Roaming")
    : env.XDG_CONFIG_HOME || join(home, ".config");
