import { readFileSync } from "node:fs";

declare const __HERDR_SWARM_VERSION__: string | undefined;

function readVersion(): string {
  try {
    const raw = readFileSync(new URL("../package.json", import.meta.url), "utf8");
    const pkg = JSON.parse(raw) as { version?: string };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

/** The package version: injected by the bundler, read from package.json when run from source. */
export const VERSION: string =
  typeof __HERDR_SWARM_VERSION__ === "string" ? __HERDR_SWARM_VERSION__ : readVersion();
