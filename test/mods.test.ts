// mods/: a mod folder is self-contained, so the code the mods share is copied
// (mods/AGENTS.md: "keep the copies in step"). This holds them to it.

import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const MODS = path.resolve(import.meta.dirname, "..", "mods");

/** A top-level declaration of a mod's file, from its first line to its closing brace. */
function block(mod: string, file: string, start: string): string {
  const text = readFileSync(path.join(MODS, mod, file), "utf8");
  const from = text.indexOf(`\n${start}`);
  expect(from, `${mod}/${file} has ${start}`).toBeGreaterThanOrEqual(0);
  const to = text.indexOf("\n}\n", from);
  expect(to, `${mod}/${file}: the end of ${start}`).toBeGreaterThan(from);
  return text.slice(from + 1, to + 3);
}

describe("the code the mods share", () => {
  it("has one Connection, copied", () => {
    const acp = block("acp", "bridge.js", "export class Connection");
    expect(block("shepherd", "bridge.js", "export class Connection")).toBe(acp);
    expect(block("swarm", "bridge.js", "export class Connection")).toBe(acp);
  });

  it("has one one-shot call, but for the client's name", () => {
    const name = /client: "[^"]+"/;
    const shepherd = block("shepherd", "bridge.js", "export async function call");
    const swarm = block("swarm", "bridge.js", "export async function call");
    expect(shepherd).toMatch(name);
    expect(swarm.replace(name, "")).toBe(shepherd.replace(name, ""));
  });

  it("has one configOption", () => {
    expect(block("shepherd", "bridge.js", "export function configOption")).toBe(
      block("acp", "bridge.js", "export function configOption"),
    );
  });

  it("reads the shepherd label one way", () => {
    expect(block("shepherd", "main.js", "function labelShepherd")).toBe(
      block("swarm", "main.js", "function labelShepherd"),
    );
  });

  it("takes another machine's t5@origin for no local shepherd", () => {
    const src = block("swarm", "main.js", "function labelShepherd");
    const read = new Function(`${src}; return labelShepherd;`)() as (
      label: string | undefined,
      address: string,
      originOf: (a: string) => string | undefined,
    ) => string | null;
    const origins: Record<string, string | undefined> = { t5: "mine", t6: undefined };
    const originOf = (a: string) => origins[a];
    expect(read("t5@mine", "lab/t2", originOf)).toBe("t5");
    expect(read("t5@theirs", "lab/t2", originOf)).toBeNull();
    // A shepherd from before the origin label: as it was read then.
    expect(read("t6@any", "lab/t2", originOf)).toBe("t6");
    expect(read("t3", "lab/t2", originOf)).toBe("lab/t3");
    expect(read("t3", "t2", originOf)).toBe("t3");
    expect(read(undefined, "t2", originOf)).toBeNull();
  });

  it("has one noTunnel, the pane's and the dialog's", () => {
    expect(`export ${block("acp-new", "main.js", "function noTunnel")}`).toBe(
      block("acp", "bridge.js", "export function noTunnel"),
    );
  });

  it("has one spinner", () => {
    const spinner = (mod: string): string =>
      readFileSync(path.join(MODS, mod, "spinner.svg"), "utf8");
    expect(spinner("shepherd")).toBe(spinner("acp"));
    expect(spinner("swarm")).toBe(spinner("acp"));
  });
});

describe("a mod's model", () => {
  interface Model {
    state: { running: boolean; turn: number; modes: { current: string | null } };
    reset(state: unknown): void;
    apply(method: string, params: unknown): boolean;
  }
  const load = async (mod: string): Promise<Model> => {
    const m = (await import(pathToFileURL(path.join(MODS, mod, "bridge.js")).href)) as {
      Model: new () => Model;
    };
    return new m.Model();
  };

  it.each(["acp", "shepherd"])("%s: a queued turn's end leaves the running one", async (mod) => {
    const model = await load(mod);
    model.reset({});
    model.apply("turn.start", { turn: 3, text: "go", source: "socket" });
    // What a cancel sends: the queued turn's end, then the running turn's.
    model.apply("turn.end", { turn: 4, stopReason: "cancelled" });
    expect(model.state.running).toBe(true);
    model.apply("turn.end", { turn: 3, stopReason: "cancelled" });
    expect(model.state.running).toBe(false);
  });

  it.each(["acp", "shepherd"])(
    "%s: loaded history resets the snapshot before a new turn",
    async (mod) => {
      const model = await load(mod);
      expect(
        model.apply("session.loaded", {
          state: {
            sessionId: "old",
            turn: 3,
            running: false,
            transcript: [
              { turn: 1, role: "user", text: "history" },
              { turn: 1, role: "agent", text: "reply" },
            ],
          },
        }),
      ).toBe(true);
      expect(model.state.turn).toBe(3);
      expect(model.state.running).toBe(false);
      model.apply("turn.start", { turn: 4, text: "continue", source: "socket" });
      expect(model.state.turn).toBe(4);
    },
  );

  it("acp: hc's JSON error reads as a sentence", async () => {
    const { hcTrouble } = (await import(
      pathToFileURL(path.join(MODS, "acp", "bridge.js")).href
    )) as { hcTrouble: (text: string) => string };
    const json =
      '{"error":{"hint":"check the program name and cwd","kind":"spawn_failed","message":"cannot start \\"x\\": No such file or directory (os error 2)"}}';
    expect(hcTrouble(json)).toBe(
      'cannot start "x": No such file or directory (os error 2) (check the program name and cwd)',
    );
    expect(hcTrouble("plain trouble\n")).toBe("plain trouble");
    expect(hcTrouble("")).toBe("hc run failed");
  });

  it("acp: a mode set as a config option moves the mode", async () => {
    const model = await load("acp");
    model.reset({ modes: { available: [{ id: "plan" }, { id: "code" }], current: "plan" } });
    const mode = (current: string) => ({
      config: [
        { id: "mode", name: "Mode", category: "mode", type: "select", current, options: [] },
      ],
    });
    model.apply("config", mode("code"));
    expect(model.state.modes.current).toBe("code");
    model.apply("config", mode("nowhere"));
    expect(model.state.modes.current).toBe("code");
  });
});

describe("the mock bridge", () => {
  it("answers every method the bridge does", () => {
    const root = path.resolve(MODS, "..");
    /** The `case "..."` labels of the request switch: from `case "hello"` to its `default:`. */
    const methods = (file: string): string[] => {
      const text = readFileSync(path.join(root, file), "utf8");
      const from = text.indexOf('case "hello":');
      const to = text.indexOf("default:", from);
      expect(from, file).toBeGreaterThanOrEqual(0);
      return [...text.slice(from, to).matchAll(/case "([a-z_.]+)":/g)].map((m) => m[1]!).sort();
    };
    expect(methods("tools/mock-bridge.mjs")).toEqual(methods("src/bridge.ts"));
  });
});
