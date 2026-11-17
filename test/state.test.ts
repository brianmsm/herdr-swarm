import { describe, expect, it } from "vitest";

import { encodeMsg, oscClear, oscReport, parseReports } from "../src/osc.ts";
import { RingBuffer } from "../src/ring.ts";
import type { SessionConfigOption } from "@agentclientprotocol/sdk";
import { findConfigOption, normalizeConfig, StateStore } from "../src/state.ts";

describe("state merge", () => {
  it("folds chunks per turn and role and lets an agent echo replace the synthetic user entry", () => {
    const s = new StateStore();
    s.addUserTurn(1, "hi");
    s.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "h" } }, 1);
    s.apply({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "i!" } }, 1);
    expect(
      s.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "a" } }, 1),
    ).toBe("a");
    s.apply({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "t" } }, 1);
    s.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "b" } }, 1);
    s.apply({ sessionUpdate: "tool_call", toolCallId: "x", title: "X" }, 2);
    s.apply({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "c" } }, 2);
    expect(s.state.transcript).toEqual([
      { turn: 1, role: "user", text: "hi!" },
      { turn: 1, role: "agent", text: "a" },
      { turn: 1, role: "thought", text: "t" },
      { turn: 1, role: "agent", text: "b" },
      { turn: 2, role: "tool", text: "X", toolCallId: "x" },
      { turn: 2, role: "agent", text: "c" },
    ]);
  });

  it("takes a tool call sent again as the same call", () => {
    const s = new StateStore();
    expect(s.apply({ sessionUpdate: "tool_call", toolCallId: "x", title: "X" }, 2)).not.toBeNull();
    s.apply({ sessionUpdate: "tool_call_update", toolCallId: "x", status: "completed" }, 2);
    // MiMo Code re-sends the call once it completes, here during a later turn.
    expect(
      s.apply({ sessionUpdate: "tool_call", toolCallId: "x", title: "X", status: "completed" }, 3),
    ).toBeNull();
    expect(s.state.transcript.filter((e) => e.toolCallId === "x")).toHaveLength(1);
    expect(s.state.toolCalls.x).toMatchObject({ status: "completed", turn: 2 });
    // Sent again as failed: said once.
    expect(
      s.apply({ sessionUpdate: "tool_call", toolCallId: "x", title: "X", status: "failed" }, 3),
    ).not.toBeNull();
    expect(
      s.apply({ sessionUpdate: "tool_call", toolCallId: "x", title: "X", status: "failed" }, 3),
    ).toBeNull();
  });

  it("merges tool call updates with arrays replaced, and replaces plan, commands and mode", () => {
    const s = new StateStore();
    expect(
      s.apply(
        {
          sessionUpdate: "tool_call",
          toolCallId: "t1",
          title: "Run",
          kind: "execute",
          status: "pending",
          locations: [{ path: "/a" }],
        },
        1,
      ),
    ).toBe("[execute] Run (pending)");
    expect(
      s.apply(
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "t1",
          status: "completed",
          locations: [{ path: "/b" }],
          title: null,
        },
        1,
      ),
    ).toBeNull();
    expect(s.state.toolCalls.t1).toEqual({
      toolCallId: "t1",
      title: "Run",
      kind: "execute",
      status: "completed",
      locations: [{ path: "/b" }],
      turn: 1,
    });
    expect(
      s.apply({ sessionUpdate: "tool_call_update", toolCallId: "t1", status: "failed" }, 1),
    ).toBe("[execute] Run (failed)");
    expect(
      s.apply({ sessionUpdate: "tool_call_update", toolCallId: "t2", status: "in_progress" }, 2),
    ).toBe("[tool] t2 (in_progress)");
    expect(s.state.toolCalls.t2?.turn).toBe(2);
    expect(s.state.transcript).toEqual([
      { turn: 1, role: "tool", text: "Run", toolCallId: "t1" },
      { turn: 2, role: "tool", text: "t2", toolCallId: "t2" },
    ]);
    s.apply(
      { sessionUpdate: "plan", entries: [{ content: "x", priority: "low", status: "pending" }] },
      1,
    );
    s.apply(
      { sessionUpdate: "plan", entries: [{ content: "y", priority: "high", status: "completed" }] },
      1,
    );
    expect(s.state.plan).toEqual([{ content: "y", priority: "high", status: "completed" }]);
    s.apply(
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "a", description: "A" }],
      },
      1,
    );
    s.apply(
      {
        sessionUpdate: "available_commands_update",
        availableCommands: [{ name: "b", description: "B" }],
      },
      1,
    );
    expect(s.state.commands).toEqual([{ name: "b", description: "B" }]);
    s.apply({ sessionUpdate: "current_mode_update", currentModeId: "yolo" }, 1);
    expect(s.state.modes.current).toBe("yolo");
  });

  it("normalises config options and keeps the mode option and modes.current in step", () => {
    const s = new StateStore();
    s.state.modes = {
      available: [
        { id: "normal", name: "Normal" },
        { id: "yolo", name: "YOLO" },
      ],
      current: "normal",
    };
    const options = (mode: string): SessionConfigOption[] => [
      {
        id: "m",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "b",
        options: [
          { group: "g1", name: "One", options: [{ value: "a", name: "A", description: "first" }] },
          { group: "g2", name: "Two", options: [{ value: "b", name: "B", description: null }] },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: mode,
        options: [
          { value: "normal", name: "Normal" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      { id: "fast", name: "Fast", type: "boolean", currentValue: true },
    ];
    s.apply({ sessionUpdate: "config_option_update", configOptions: options("yolo") }, 0);
    expect(s.state.config).toEqual([
      {
        id: "m",
        name: "Model",
        category: "model",
        type: "select",
        current: "b",
        options: [
          { value: "a", name: "A", description: "first", group: "One" },
          { value: "b", name: "B", group: "Two" },
        ],
      },
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        current: "yolo",
        options: [
          { value: "normal", name: "Normal" },
          { value: "yolo", name: "YOLO" },
        ],
      },
      { id: "fast", name: "Fast", category: null, type: "boolean", current: true, options: [] },
    ]);
    expect(s.state.modes.current).toBe("yolo");
    s.apply({ sessionUpdate: "current_mode_update", currentModeId: "normal" }, 0);
    expect(s.state.config[1]!.current).toBe("normal");
    expect(normalizeConfig(null)).toEqual([]);

    // An alias goes by category first, then anything by id, then by category.
    const config = s.state.config;
    expect(findConfigOption(config, "model")!.id).toBe("m");
    expect(findConfigOption(config, "m")!.id).toBe("m");
    expect(findConfigOption(config, "fast")!.id).toBe("fast");
    expect(findConfigOption(config, "effort")).toBeUndefined();
    expect(
      findConfigOption(
        [{ id: "effort", name: "E", category: null, type: "select", current: "x", options: [] }],
        "effort",
      )!.id,
    ).toBe("effort");
  });

  it("keeps only the tail of a single entry that outgrows the cap", () => {
    const s = new StateStore(100);
    for (let i = 0; i < 30; i++) {
      s.apply(
        {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `${i}`.padStart(10, "é") },
        },
        1,
      );
    }
    expect(s.state.transcript).toHaveLength(1);
    const text = s.state.transcript[0]!.text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(100);
    expect(text.endsWith("29")).toBe(true);
    expect(text).not.toContain("\uFFFD");
  });

  it("cuts that tail at a character, whatever the character's length", () => {
    // 3 bytes then 4-byte characters: the cap of 9 falls after the first byte of an emoji.
    const s = new StateStore(9);
    s.apply(
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "abc😀😀😀" } },
      1,
    );
    expect(s.state.transcript[0]!.text).toBe("😀😀");
  });

  it("prunes tool calls older than the oldest surviving turn", () => {
    const s = new StateStore(100);
    s.apply({ sessionUpdate: "tool_call", toolCallId: "old", title: "Old" }, 1);
    s.apply({ sessionUpdate: "tool_call", toolCallId: "new", title: "New" }, 9);
    for (let i = 2; i < 12; i++) {
      s.apply(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(30) } },
        i,
      );
    }
    expect(s.state.transcript[0]!.turn).toBeGreaterThan(1);
    expect(s.state.toolCalls.old).toBeUndefined();
    expect(s.state.toolCalls.new).toBeDefined();
  });

  it("drops the oldest entries past the transcript cap", () => {
    const s = new StateStore(100);
    for (let i = 0; i < 10; i++)
      s.apply(
        { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "x".repeat(30) } },
        i,
      );
    expect(s.state.transcript.length).toBe(3);
    expect(s.state.transcript[0]!.turn).toBe(7);
  });
});

describe("osc 7501", () => {
  it("formats reports and clears", () => {
    expect(oscReport({ state: "idle" }, "claude-acp")).toBe(
      "\x1b]7501;state=idle:app=claude-acp\x1b\\",
    );
    expect(oscReport({ state: "blocked", kind: "permission", msg: "Run ls" }, "a b")).toBe(
      "\x1b]7501;state=blocked:app=a-b:kind=permission:msg=UnVuIGxz\x1b\\",
    );
    expect(oscClear()).toBe("\x1b]7501;state=clear\x1b\\");
    expect(parseReports("x\x1b]7501;state=done:app=z\x1b\\y\x1b]7501;state=clear\x07")).toEqual([
      { state: "done", app: "z" },
      { state: "clear" },
    ]);
  });

  it("caps msg at 2048 decoded bytes on a character boundary and strips control characters", () => {
    const long = "é".repeat(2000);
    const encoded = encodeMsg(long);
    const decoded = Buffer.from(encoded, "base64").toString("utf8");
    expect(Buffer.byteLength(decoded)).toBeLessThanOrEqual(2048);
    expect(decoded).toMatch(/^é+$/);
    expect(Buffer.from(encodeMsg("a\nb\tc\x1b[0m"), "base64").toString()).toBe("a b c [0m");
    expect(oscReport({ state: "error", msg: "x".repeat(5000) }, "a").length).toBeLessThan(4096);
  });
});

describe("ring buffer", () => {
  it("keeps the tail", () => {
    const r = new RingBuffer(10);
    r.append("abcdef");
    r.append("ghijkl");
    expect(r.toString()).toBe("cdefghijkl");
    expect(r.tail(3)).toBe("jkl");
    expect(r.length).toBe(10);
  });
});
