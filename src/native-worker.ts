import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { configDir } from "./paths.ts";

const execute = promisify(execFile);
const tools = fileURLToPath(new URL("../tools/clipboard/", import.meta.url));

/** Keep the core Node version unchanged. The native worker is optional. */
export async function nativeNode(): Promise<string> {
  const configured =
    process.env.HERDR_SWARM_CLIPBOARD_NODE ??
    (await readFile(path.join(configDir(), "clipboard-node"), "utf8").catch(() => "")).trim();
  if (configured) {
    if (!path.isAbsolute(configured))
      throw new Error("clipboard-node must name an absolute Node executable");
    return configured;
  }
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major! > 26 || (major === 26 && minor! >= 1)) return process.execPath;
  throw new Error("Native Wayland/image reduction requires Node 26.1+; configure clipboard-node");
}

export async function runNativeWorker(
  name: "wayland-reader.mjs" | "normalize.mjs" | "x11-worker.mjs",
  args: string[],
  timeout = 7000,
) {
  const isNative = name !== "x11-worker.mjs";
  const node = isNative ? await nativeNode() : process.execPath;
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  const result = await execute(
    node,
    [...(isNative ? ["--experimental-ffi"] : []), path.join(tools, name), ...args],
    { timeout, killSignal: "SIGKILL", maxBuffer: 256 * 1024, env, encoding: "utf8" },
  );
  return JSON.parse(result.stdout) as unknown;
}
