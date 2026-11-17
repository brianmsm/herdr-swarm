/**
 * A shepherd's view of its members: the terminals hc started under it
 * (children) and those labelled `herdr.swarm.shepherd=<its address>`
 * (adopted). The `Watcher` follows both through three `hc events` processes
 * (its children, its label, and its label as another machine's terminals carry it),
 * keeps one member map, and turns what happens into `SwarmEvent`s, with the
 * details (a reply, the pending permissions) fetched through the swarm
 * library before an event is handed on. It opens no sockets of its own.
 */
import path from "node:path";

import {
  HcError,
  hcEvents,
  hcGet,
  hcLabel,
  splitAddress,
  type HcEvent,
  type HcEventsSnapshot,
  type HcEventStream,
  type HcTerminal,
} from "./hc.ts";
import { CAP_RULES, type Caps, type GsdNext } from "./gsd/next.ts";
import { gitRoot } from "./gsd/resolver.ts";
import {
  isShepherd,
  labelledShepherd,
  ROLE_LABEL,
  SHEPHERD_LABEL,
  SHEPHERD_ROLE,
  shepherdLabelValue,
} from "./membership.ts";
import type { OscKind } from "./osc.ts";
import {
  cancel,
  gsdSupervised,
  gsdSupervisedReason,
  isBridge,
  lastAgentText,
  pendingPermissions,
} from "./swarm.ts";
import { errorMessage, tailChars, withTimeout } from "./util.ts";

/** The labels: `membership.ts` holds them, for `swarm.ts` too. */
export { ROLE_LABEL, SHEPHERD_LABEL, SHEPHERD_ROLE };
/** A `done` event keeps this many characters of the reply, the last ones. */
export const EVENT_REPLY_CAP = 4000;
/** Waits between restarts of an `hc events` process; the last one repeats. */
const BACKOFF_MS = [1000, 2000, 5000, 10_000];
/** A created child's `joined` waits this long for its labels and first status report. */
const JOIN_SETTLE_MS = 1000;
const ENRICH_TIMEOUT_MS = 15_000;
/** The GSD rules' suggestion for one `done`: `hc get`, git, and a router that may take 20 s. */
const GSD_TIMEOUT_MS = 45_000;
/**
 * A template child that reports no status may sit behind a dialog: hc tries
 * its first message for up to 60 s and then records `first_message` on the
 * terminal, with no event. Its `joined` waits for that record, looked up this
 * often, for at most this long.
 */
const FIRST_MESSAGE_POLL_MS = 3000;
const FIRST_MESSAGE_WAIT_MS = 70_000;

export type MemberStatus = "idle" | "working" | "blocked" | "done" | "error";
export type MemberKind = "bridge" | "tui";
export type MemberVia = "child" | "adopted";

/** `Member` in docs/bridge-protocol.md. */
export interface Member {
  terminal: string;
  name: string | null;
  agent: string;
  kind: MemberKind;
  via: MemberVia;
  status: MemberStatus | null;
  msg: string | null;
  turn: number;
  /** hc could not send it its first message and it has not been ready since: likely behind a dialog. */
  task?: "not sent";
  /** `--gsd`: a cap (stall, rate-repo, rate-global) holds it until the person acts. */
  held?: { rule: string; reason: string };
}

/** What `adopt` answers: the member, and who else of this shepherd works on its checkout. */
export interface Adopted extends Member {
  /**
   * The shepherd's other members of this machine whose cwd is in the same
   * checkout (git toplevel) as this one's: they change one working tree.
   * Absent when there are none or it could not be worked out.
   */
  sharedCheckout?: string[];
}

export type SwarmEventType =
  "joined" | "left" | "ready" | "done" | "blocked" | "error" | "exit" | "note";

export interface EventPermission {
  requestId: string;
  title: string;
  options: { optionId: string; name: string; kind: string }[];
}

/** `Event` in docs/bridge-protocol.md, without what the bridge adds (`id`, `batch`, `dropped`). */
export interface SwarmEvent {
  type: SwarmEventType;
  at: number;
  terminal: string;
  name: string | null;
  agent: string;
  kind: MemberKind;
  via: MemberVia;
  msg?: string;
  turn?: number;
  reply?: string;
  truncated?: true;
  blocked?: OscKind;
  permissions?: EventPermission[];
  /** joined, ready: hc could not send the member its first message (template body and task). */
  task?: "not sent";
  /** exit: hc's reason. joined with `task`: why hc did not send. */
  reason?: string;
  exitCode?: number | null;
  enrichError?: string;
  /** done, `--gsd`, a TUI member in a GSD project: what the GSD rules would do next. note: what a re-check found. */
  next?: GsdNext;
  /** done, `--gsd`: working out `next` failed. */
  nextError?: string;
  /**
   * The shepherd's bridge already acted on this event without its agent
   * (`--golden`): what it did. Such an event is a note: the bridge starts no
   * turn for it and hands it over with the next event that needs the agent.
   */
  handled?: string;
}

/**
 * The GSD rules for a `--gsd` shepherd: `next` answers for a TUI member's
 * fresh record and the screen its `done` event read; `caps` gets the advances
 * the watcher sees confirmed. The bridge builds it from `gsd/next.ts`; tests
 * pass a fake.
 */
export interface GsdAdvisor {
  /** `signal` aborts when the watcher stops waiting (the timeout): an advisor that acts stops then. */
  next: (
    info: HcTerminal,
    screenText: string | null,
    signal: AbortSignal,
  ) => Promise<GsdNext | null>;
  caps: Caps;
  /** Ask about a TUI member's `blocked` too (`--golden`: a question menu); its screen is not read. */
  blocked?: boolean;
  /** How long one answer may take (default `GSD_TIMEOUT_MS`); `--golden` acts within it. */
  timeoutMs?: number;
  /** The member left or exited: forget what was kept about it. */
  forget?: (terminal: string) => void;
  /**
   * Called once when the watcher starts, with the way for the advisor to say
   * something about a member on its own, after an act no event asked for
   * (`--golden`'s re-check of a sibling hold). It becomes a `note` event of
   * that member, behind any of its events still waiting, and starts no turn.
   */
  attach?: (
    note: (
      terminal: string,
      what: { handled?: string; next?: GsdNext; nextError?: string },
    ) => void,
  ) => void;
}

export interface WatcherOptions {
  onEvent?: (event: SwarmEvent) => void;
  /** The full list, whenever a member joins or leaves or one of its fields changes. */
  onMembers?: (members: Member[]) => void;
  /** `--gsd`: a TUI member's `done` carries the GSD rules' suggestion. */
  gsd?: GsdAdvisor;
  /** The checkout a cwd is in, for `adopt`'s `sharedCheckout` (default: git's toplevel). */
  checkoutOf?: (cwd: string) => Promise<string | null>;
  /** Tests shorten these. */
  backoffMs?: number[];
  joinSettleMs?: number;
  enrichTimeoutMs?: number;
  gsdTimeoutMs?: number;
  firstMessagePollMs?: number;
  firstMessageWaitMs?: number;
}

export interface InterruptResult {
  interrupted: string[];
  failed: { terminal: string; error: string }[];
}

export interface ReleaseResult {
  released: string[];
  failed: { terminal: string; error: string }[];
}

const STATES: readonly string[] = ["idle", "working", "blocked", "done", "error"];
const BLOCKED_KINDS: readonly string[] = ["permission", "question", "auth"];

type HcStatus = NonNullable<HcTerminal["status"]>;

/**
 * hc words a first message's reason on the terminal's own machine ("hc read
 * t7"): name the terminal as this machine addresses it ("home/t7").
 */
export function hereAddress(reason: string, address: string): string {
  const slash = address.lastIndexOf("/");
  if (slash < 0) return reason;
  const local = address.slice(slash + 1);
  return reason.replace(
    new RegExp(`(^|[^\\w/])${local.replace(/[^\w]/g, "\\$&")}(?!\\w)`, "g"),
    `$1${address}`,
  );
}

/** An event of a member that waits its turn: a `done` still to get its suggestion, or one ready to go. */
type Deferred =
  | {
      suggest: true;
      type: "done" | "blocked";
      screen: string | null;
      extra: Partial<SwarmEvent>;
    }
  | { suggest: false; deliver: () => void };

interface Tracked {
  /** The terminal's record as last known: labels, name, template, argv, parent. */
  info: HcTerminal;
  child: boolean;
  adopted: boolean;
  member: Member;
  /** The `app` of its last status report; a cleared status keeps it. */
  app: string | null;
  /** The `kind` of its blocked status. */
  blocked: string | null;
  /** The turn of the last `done` event, so a reconnect does not repeat it. */
  doneTurn: number;
  /** The newest hc event sequence applied: two streams carry a member that is child and adopted. */
  seq: number;
  /** `joined` is still to go out. */
  joinTimer: NodeJS.Timeout | null;
  /** A held `joined` goes out by then, whatever hc says about the first message. */
  joinDeadline: number;
  /** It reported a status at some point. */
  reported: boolean;
  /** hc's `first_message` was read: it is set once, when hc sent or gave up. */
  firstMessageKnown: boolean;
  /**
   * hc gave up on the first message and the member has not worked since: its
   * `joined` says so, and its first `idle` is a `ready` event.
   */
  taskUnsent: { reason: string | null } | null;
  /** `--gsd`: the suggestion its last `done` carried, until it next starts working. */
  lastNext: GsdNext | null;
  /**
   * `--gsd`: a `done` of this member is waiting for its suggestion, which is
   * worked out off the watcher's queue. Its events wait here, in order, so
   * none overtakes that `done`; other members' events are not held up.
   */
  deferred: Deferred[] | null;
}

interface Stream {
  which: "children" | "label";
  filter: string[];
  proc: HcEventStream | null;
  attempt: number;
  timer: NodeJS.Timeout | null;
  synced: boolean;
  /** The newest hc sequence this stream delivered, in a snapshot or an event. */
  seq: number;
}

/** `Watcher.adopt` said no: the terminal cannot be this shepherd's member. */
export class AdoptRefused extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "AdoptRefused";
  }
}

/** Whether `address` is a live terminal running a shepherd: what makes a `herdr.swarm.shepherd` label current. */
export async function isLiveShepherd(address: string): Promise<boolean> {
  return isShepherd(await hcGet(address).catch(() => null));
}

export class Watcher {
  /** The shepherd's own terminal: never a member, never the subject of an event. */
  readonly me: string;
  private readonly opts: WatcherOptions;
  private readonly tracked = new Map<string, Tracked>();
  private readonly streams: Stream[];
  /** Everything that changes the member map runs here, one at a time, so events keep their order. */
  private queue: Promise<void> = Promise.resolve();
  private readyWaiters: (() => void)[] = [];
  private started = false;
  private closed = false;
  /** The last `releaseAll` of the shepherd's exit ran: no terminal is adopted any more. */
  private leaving = false;
  private membersJson = "[]";
  /** Events whose details are being fetched. */
  private fetching = 0;

  constructor(me: string, opts: WatcherOptions = {}) {
    this.me = me;
    this.opts = opts;
    // One process each: one with several filters would match only terminals that pass
    // them all. The second label is the one this shepherd sets on another machine's terminals.
    this.streams = [
      { which: "children", filter: ["--children-of", me] },
      { which: "label", filter: ["--label", `${SHEPHERD_LABEL}=${me}`] },
      { which: "label", filter: ["--label", `${SHEPHERD_LABEL}=${shepherdLabelValue(me, "-/-")}`] },
    ].map((s) => ({
      which: s.which as Stream["which"],
      filter: s.filter,
      proc: null,
      attempt: 0,
      timer: null,
      synced: false,
      seq: 0,
    }));
  }

  /** Start the `hc events` processes; they are restarted when they end, until `close`. */
  start(): void {
    if (this.started || this.closed) return;
    this.started = true;
    this.opts.gsd?.attach?.((terminal, what) => this.note(terminal, what));
    for (const stream of this.streams) this.open(stream);
  }

  /** Resolves once every stream delivered its first snapshot. */
  ready(): Promise<void> {
    if (this.streams.every((s) => s.synced)) return Promise.resolve();
    return new Promise((resolve) => this.readyWaiters.push(resolve));
  }

  members(): Member[] {
    return [...this.tracked.values()].map((t) => ({ ...t.member }));
  }

  /** How many members report `working`. */
  working(): number {
    let n = 0;
    for (const t of this.tracked.values()) if (t.member.status === "working") n++;
    return n;
  }

  /**
   * An event is on its way that the member list does not show yet: one whose
   * details are being fetched, or a new child's `joined` that is held back
   * (for a template child without a status, until hc settled its first message).
   */
  settling(): boolean {
    if (this.fetching > 0) return true;
    for (const t of this.tracked.values()) if (t.joinTimer) return true;
    return false;
  }

  /**
   * Make a running terminal a member by labelling it, on this machine or
   * another (`membership.ts` has the label's value). Refused for the shepherd
   * itself, a finished or unknown terminal, and one that has another live
   * shepherd, by its label or as that shepherd's child, or the label of a
   * shepherd on a machine that cannot be asked; a stale label is overwritten. A terminal that is a member already
   * comes back as it is.
   */
  async adopt(address: string): Promise<Adopted> {
    const member = await this.adoptMember(address);
    const shared = await this.sharedCheckout(address);
    return shared.length > 0 ? { ...member, sharedCheckout: shared } : member;
  }

  /**
   * The shepherd's other members of this machine in the checkout `address`
   * works in. A warning, never a refusal (S3): two members on one checkout
   * is a shape the user may want, and one they should hear about. Failing to
   * work it out fails nothing.
   */
  private async sharedCheckout(address: string): Promise<string[]> {
    const local = (terminal: string): boolean => splitAddress(terminal).machine === null;
    if (!local(address)) return [];
    const checkoutOf = this.opts.checkoutOf ?? gitRoot;
    const rootOf = async (terminal: string): Promise<string | null> => {
      const cwd = (await hcGet(terminal)).cwd;
      return cwd ? checkoutOf(cwd) : null;
    };
    const work = (async () => {
      const root = await rootOf(address);
      if (root === null) return [];
      const others = this.members()
        .map((m) => m.terminal)
        .filter((terminal) => terminal !== address && local(terminal));
      const roots = await Promise.all(others.map((terminal) => rootOf(terminal).catch(() => null)));
      return others.filter((_, i) => roots[i] === root);
    })();
    try {
      return await withTimeout(work, this.enrichTimeout());
    } catch {
      return [];
    }
  }

  private async adoptMember(address: string): Promise<Member> {
    this.refuseWhenLeaving();
    if (address === this.me) throw new AdoptRefused(`${address} is the shepherd itself`);
    const existing = this.tracked.get(address);
    if (existing) return { ...existing.member };
    let info: HcTerminal;
    try {
      info = { ...(await hcGet(address)), address };
    } catch (err) {
      if (err instanceof HcError && err.kind === "not_found") {
        throw new AdoptRefused(`no terminal ${address}`, { cause: err });
      }
      throw err;
    }
    if (info.state === "finished") throw new AdoptRefused(`${address} has finished`);
    if (gsdSupervised(info)) throw new AdoptRefused(gsdSupervisedReason(address));
    const owner = labelledShepherd(info.labels?.[SHEPHERD_LABEL], address);
    const mine = owner?.address === this.me;
    if (owner && !mine) {
      if (owner.address === null) {
        // A shepherd of a machine this one cannot ask: its label stands until someone takes it off.
        throw new AdoptRefused(
          `${address} carries the label of a shepherd on another machine (${owner.value}); release it there, or remove its ${SHEPHERD_LABEL} label if that shepherd is gone`,
        );
      }
      if (await isLiveShepherd(owner.address)) {
        throw new AdoptRefused(`${address} already belongs to the shepherd ${owner.address}`);
      }
    }
    // A child of another shepherd is its member without any label.
    const parent = info.parent;
    if (parent && parent !== this.me && (await isLiveShepherd(parent))) {
      throw new AdoptRefused(`${address} already belongs to the shepherd ${parent}`);
    }
    this.refuseWhenLeaving();
    const value = shepherdLabelValue(this.me, address);
    if (!mine) {
      const err = await hcLabel(address, { [SHEPHERD_LABEL]: value });
      if (err) throw err;
    }
    // The label's own event arrives too; whichever comes first makes the member.
    const member = await this.run(() => {
      const labelled = {
        ...info,
        labels: { ...info.labels, [SHEPHERD_LABEL]: owner && mine ? owner.value : value },
      };
      const t = this.tracked.get(address) ?? this.consider(labelled, 0, false);
      if (!t) throw new Error(`${address} could not be adopted`);
      this.membersChanged();
      return { ...t.member };
    });
    if (this.leaving) {
      // The exit's release took its list before this label was set: take it off again.
      await this.release(address).catch(() => undefined);
      this.refuseWhenLeaving();
    }
    return member;
  }

  /** Whether these labels, on the terminal `address`, name this shepherd. */
  private labelIsMine(labels: Record<string, string> | undefined, address: string): boolean {
    return labelledShepherd(labels?.[SHEPHERD_LABEL], address)?.address === this.me;
  }

  private refuseWhenLeaving(): void {
    if (this.closed || this.leaving) throw new Error("the shepherd is closing");
  }

  /** Remove the label from an adopted member. False, and nothing done, for a child or a non-member. */
  async release(address: string): Promise<boolean> {
    const t = this.tracked.get(address);
    if (!t || !t.adopted) return false;
    const err = await hcLabel(address, { [SHEPHERD_LABEL]: "" });
    if (err) throw err;
    await this.run(() => {
      const now = this.tracked.get(address);
      if (!now || !now.adopted) return;
      const labels = { ...now.info.labels };
      delete labels[SHEPHERD_LABEL];
      this.relabel(now, labels);
      this.membersChanged();
    });
    return true;
  }

  /**
   * Release every adopted member; failures are collected. `last` is the
   * shepherd's exit: an adoption still under way is undone, and none is taken
   * afterwards.
   */
  async releaseAll(last = false): Promise<ReleaseResult> {
    if (last) this.leaving = true;
    const result: ReleaseResult = { released: [], failed: [] };
    const adopted = [...this.tracked.values()].filter((t) => t.adopted);
    await Promise.all(
      adopted.map(async (t) => {
        const terminal = t.member.terminal;
        try {
          await this.release(terminal);
          result.released.push(terminal);
        } catch (err) {
          result.failed.push({ terminal, error: errorMessage(err) });
        }
      }),
    );
    return result;
  }

  /**
   * Interrupt every member (or only those that joined `via`): a bridge's turn
   * is cancelled, any other terminal gets `hc interrupt`. Failures are collected.
   */
  async interruptAll(via?: MemberVia): Promise<InterruptResult> {
    const result: InterruptResult = { interrupted: [], failed: [] };
    const targets = this.members().filter((m) => via === undefined || m.via === via);
    await Promise.all(
      targets.map(async (m) => {
        try {
          await cancel(m.terminal);
          result.interrupted.push(m.terminal);
        } catch (err) {
          result.failed.push({ terminal: m.terminal, error: errorMessage(err) });
        }
      }),
    );
    return result;
  }

  /** End the `hc events` processes. No event or member list goes out afterwards. */
  close(): void {
    this.closed = true;
    for (const stream of this.streams) {
      if (stream.timer) clearTimeout(stream.timer);
      stream.timer = null;
      stream.proc?.close();
      stream.proc = null;
    }
    for (const t of this.tracked.values()) {
      if (t.joinTimer) clearTimeout(t.joinTimer);
      t.joinTimer = null;
    }
    for (const resolve of this.readyWaiters.splice(0)) resolve();
  }

  // ---- the streams ------------------------------------------------------------

  private open(stream: Stream): void {
    if (this.closed) return;
    try {
      stream.proc = hcEvents(stream.filter, {
        snapshot: (snapshot) => {
          stream.attempt = 0;
          this.handle(() => this.onSnapshot(stream, snapshot));
        },
        event: (event) => this.handle(() => this.onEvent(stream, event)),
        exit: () => this.retry(stream),
      });
    } catch {
      this.retry(stream);
    }
  }

  /** The process ended (the core restarted, or hc is not there yet): start it again, later each time. */
  private retry(stream: Stream): void {
    stream.proc = null;
    if (this.closed) return;
    const steps = this.opts.backoffMs ?? BACKOFF_MS;
    const delay = steps[Math.min(stream.attempt, steps.length - 1)] ?? 1000;
    stream.attempt++;
    stream.timer = setTimeout(() => {
      stream.timer = null;
      this.open(stream);
    }, delay);
  }

  private run<T>(fn: () => T | Promise<T>): Promise<T> {
    const next = this.queue.then(fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Queue a stream's line; nothing of it is applied once the watcher closed. */
  private handle(fn: () => void | Promise<void>): void {
    void this.run(async () => {
      if (this.closed) return;
      await fn();
      this.membersChanged();
    }).catch(() => undefined);
  }

  /**
   * A snapshot: the first line of a stream, and of every restart. Members the
   * stream covered that are not live in it have ended or left; live terminals
   * not known yet join; the others take the record's status, which produces
   * the event of a change that happened while the stream was down, once.
   */
  private async onSnapshot(stream: Stream, snapshot: HcEventsSnapshot): Promise<void> {
    if (snapshot.seq < stream.seq) {
      // This stream went backwards, so the core numbers from the start again: what
      // was applied before says nothing now. Only a stream's own numbers tell: the
      // other stream may be ahead of this snapshot, and its events must stand.
      for (const t of this.tracked.values()) t.seq = 0;
      for (const s of this.streams) s.seq = 0;
    }
    stream.seq = snapshot.seq;
    const live = new Map<string, HcTerminal>();
    const finished = new Map<string, HcTerminal>();
    for (const record of snapshot.terminals) {
      if (typeof record.address !== "string") continue;
      (record.state === "finished" ? finished : live).set(record.address, record);
    }
    for (const t of [...this.tracked.values()]) {
      const covered = stream.which === "children" ? t.child : t.adopted;
      // A newer event than the snapshot already says more.
      if (!covered || t.seq > snapshot.seq) continue;
      const address = t.member.terminal;
      const now = live.get(address) ?? finished.get(address) ?? (await this.lookup(address));
      if (now === undefined) continue;
      if (now === null) this.exit(t, "removed", null);
      else if (now.state === "finished") {
        this.exit(t, now.reason ?? "exited", now.exit_code ?? null);
      } else {
        t.seq = Math.max(t.seq, snapshot.seq);
        await this.update(t, now);
      }
    }
    for (const record of live.values()) {
      if (!this.tracked.has(record.address)) this.consider(record, snapshot.seq, false);
    }
    if (!stream.synced) {
      stream.synced = true;
      if (this.streams.every((s) => s.synced)) {
        for (const resolve of this.readyWaiters.splice(0)) resolve();
      }
    }
  }

  /** `hc get`: the record, null when hc has no such terminal, undefined when hc did not answer. */
  private async lookup(address: string): Promise<HcTerminal | null | undefined> {
    try {
      return { ...(await hcGet(address)), address };
    } catch (err) {
      return err instanceof HcError && err.kind === "not_found" ? null : undefined;
    }
  }

  private async onEvent(stream: Stream, event: HcEvent): Promise<void> {
    const address = event.terminal;
    stream.seq = Math.max(stream.seq, event.seq);
    if (address === this.me) return;
    const t = this.tracked.get(address);
    if (t) {
      // The other stream delivered it already.
      if (event.seq > 0 && event.seq <= t.seq) return;
      t.seq = Math.max(t.seq, event.seq);
    }
    const data = (event.data ?? {}) as Record<string, unknown>;
    switch (event.type) {
      case "created":
        // A record without labels yet: a template's bridge sets them once it runs.
        if (!t) this.consider({ ...(data as HcTerminal), address }, event.seq, true);
        return;
      case "status":
        if (t) await this.applyStatus(t, (data.status ?? null) as HcStatus | null);
        return;
      case "turn":
        if (t && typeof data.turn === "number") {
          t.member.turn = data.turn;
          if (t.member.status === "done") t.doneTurn = Math.max(t.doneTurn, data.turn);
        }
        return;
      case "labels": {
        const labels = (data.labels ?? {}) as Record<string, string>;
        if (t) this.relabel(t, labels);
        else if (this.labelIsMine(labels, address)) {
          // The event carries the labels only.
          const info = await this.lookup(address);
          if (info && !this.tracked.has(address)) this.consider(info, event.seq, false);
        }
        return;
      }
      case "finished": {
        if (!t) return;
        const reason = typeof data.reason === "string" ? data.reason : "exited";
        this.exit(t, reason, typeof data.exit_code === "number" ? data.exit_code : null);
        return;
      }
      case "removed":
        if (t) this.exit(t, "removed", null);
        return;
      default:
        // heartbeat, and whatever hc adds.
        return;
    }
  }

  // ---- the member map -----------------------------------------------------------

  /**
   * Track `info` when it is a live child or carries this shepherd's label.
   * `defer` holds its `joined` back until its first status report or the
   * settle time, so the event names the agent and kind its labels give it. A
   * template member without a status is held until hc settled its first message.
   */
  private consider(info: HcTerminal, seq: number, defer: boolean): Tracked | null {
    if (info.address === this.me || info.state === "finished") return null;
    const child = info.parent === this.me;
    const adopted = this.labelIsMine(info.labels, info.address);
    if (!child && !adopted) return null;
    const status = info.status ?? null;
    const state = stateOf(status);
    const turn = typeof info.turn === "number" ? info.turn : 0;
    const t: Tracked = {
      info,
      child,
      adopted,
      member: {
        terminal: info.address,
        name: null,
        agent: "",
        kind: "tui",
        via: "child",
        status: state,
        msg: status?.msg ?? null,
        turn,
      },
      app: status?.app ?? null,
      blocked: state === "blocked" ? (status?.kind ?? null) : null,
      // What it reports now is where the shepherd came in, not news.
      doneTurn: state === "done" ? turn : -1,
      seq,
      joinTimer: null,
      joinDeadline:
        (typeof info.created_ms === "number" ? info.created_ms : Date.now()) +
        (this.opts.firstMessageWaitMs ?? FIRST_MESSAGE_WAIT_MS),
      reported: state !== null,
      firstMessageKnown: false,
      taskUnsent: null,
      lastNext: null,
      deferred: null,
    };
    // Idle and never prompted: when hc gave up on its task, it sits ready without one.
    const idleUnprompted = state === "idle" && turn === 0;
    this.noteFirstMessage(t, info, idleUnprompted);
    this.describe(t);
    this.tracked.set(info.address, t);
    if (defer && state === null) this.armJoin(t, this.opts.joinSettleMs ?? JOIN_SETTLE_MS);
    // Found in a snapshot or by its label while hc is still trying its first message.
    else if (state === null && this.awaitsFirstMessage(t) && Date.now() < t.joinDeadline) {
      this.armJoin(t, this.opts.firstMessagePollMs ?? FIRST_MESSAGE_POLL_MS);
    } else {
      this.emit(t, "joined");
      if (t.taskUnsent && idleUnprompted) {
        // First seen when its dialog was gone already: no later `idle` would say so.
        this.setUnsent(t, null);
        this.emit(t, "ready", { task: "not sent" });
      }
    }
    return t;
  }

  /**
   * Read hc's `first_message` from a record. `{sent: false}` on a member that
   * has reported no status yet (or, with `ready`, only just its first `idle`)
   * means its task is still undelivered: hc does not try again.
   */
  private noteFirstMessage(t: Tracked, record: HcTerminal, ready = false): void {
    const first = record.first_message;
    if (t.firstMessageKnown || !first || typeof first.sent !== "boolean") return;
    t.firstMessageKnown = true;
    if (first.sent || (t.reported && !ready)) return;
    const reason = typeof first.reason === "string" ? first.reason : null;
    this.setUnsent(t, { reason: reason === null ? null : hereAddress(reason, t.member.terminal) });
  }

  /** Set or clear the unsent task, on the member as well, where the console reads it. */
  private setUnsent(t: Tracked, unsent: { reason: string | null } | null): void {
    t.taskUnsent = unsent;
    if (unsent) t.member.task = "not sent";
    else delete t.member.task;
    if (this.tracked.get(t.member.terminal) === t) this.membersChanged();
  }

  /** hc may still be trying to send this member its first message, or about to say it could not. */
  private awaitsFirstMessage(t: Tracked): boolean {
    return Boolean(t.info.template) && !t.firstMessageKnown;
  }

  private armJoin(t: Tracked, ms: number): void {
    t.joinTimer = setTimeout(() => this.handle(() => this.joinDue(t)), ms);
  }

  /**
   * The settle time of a held `joined` is over. A template child that still
   * reports nothing is looked up for hc's verdict on its first message, and
   * `joined` waits on while hc has none.
   */
  private async joinDue(t: Tracked): Promise<void> {
    if (!t.joinTimer) return;
    if (this.awaitsFirstMessage(t)) {
      const record = await this.lookup(t.member.terminal);
      if (!t.joinTimer) return;
      if (record) this.noteFirstMessage(t, record);
      if (!t.firstMessageKnown && Date.now() < t.joinDeadline) {
        this.armJoin(t, this.opts.firstMessagePollMs ?? FIRST_MESSAGE_POLL_MS);
        return;
      }
    }
    this.flushJoin(t);
  }

  /** Name, agent, kind and via from the record. */
  private describe(t: Tracked): void {
    const labels = t.info.labels ?? {};
    const program = t.info.argv?.[0] ? path.basename(t.info.argv[0]) : null;
    t.member.name = t.info.name ?? null;
    t.member.agent =
      labels["herdr.swarm.agent"] ?? t.app ?? t.info.template ?? program ?? "unknown";
    t.member.kind = isBridge(t.info) ? "bridge" : "tui";
    t.member.via = t.child ? "child" : "adopted";
  }

  /** New labels: the kind and agent may change, and an adopted member without the label has left. */
  private relabel(t: Tracked, labels: Record<string, string>): void {
    t.info = { ...t.info, labels };
    t.adopted = this.labelIsMine(labels, t.member.terminal);
    if (!t.child && !t.adopted) {
      this.flushJoin(t);
      this.tracked.delete(t.member.terminal);
      this.opts.gsd?.forget?.(t.member.terminal);
      this.emit(t, "left");
      return;
    }
    this.describe(t);
  }

  /** A full record for a member already tracked (a snapshot, or `hc get`). */
  private async update(t: Tracked, record: HcTerminal): Promise<void> {
    t.info = { ...record, address: t.member.terminal };
    t.child = record.parent === this.me;
    this.relabel(t, record.labels ?? {});
    if (!this.tracked.has(t.member.terminal)) return;
    this.noteFirstMessage(t, record);
    const turn = typeof record.turn === "number" ? record.turn : t.member.turn;
    await this.applyStatus(t, record.status ?? null, turn);
  }

  /**
   * A status report. `working` and `idle` are tracked only. `done` is an
   * event when the status becomes done (hc repeats reports) or, from a
   * record, when the turn moved on; `blocked` and `error` when the status, or
   * what it says, changed. The first `idle` of a member whose first message
   * hc could not send is the `ready` event.
   */
  private async applyStatus(t: Tracked, status: HcStatus | null, turn?: number): Promise<void> {
    const prev = t.member.status;
    const prevMsg = t.member.msg;
    const prevBlocked = t.blocked;
    const next = stateOf(status);
    if (status?.app) t.app = status.app;
    t.member.status = next;
    t.member.msg = status?.msg ?? null;
    t.blocked = next === "blocked" ? (status?.kind ?? null) : null;
    // hc counts a turn when the status leaves `working`; its `turn` event follows the report.
    if (turn !== undefined) t.member.turn = turn;
    else if (prev === "working" && next !== "working" && next !== null) t.member.turn += 1;
    const first = !t.reported && next !== null;
    if (next !== null) t.reported = true;
    if (first && next === "idle" && this.awaitsFirstMessage(t)) {
      // hc may have given up since the last look, and says so on the record only.
      const record = await this.lookup(t.member.terminal);
      if (record) this.noteFirstMessage(t, record, true);
    }
    this.describe(t);
    this.flushJoin(t);
    const wasUnsent =
      t.taskUnsent !== null && next !== null && next !== "blocked" && next !== "error";
    if (wasUnsent) {
      t.taskUnsent = null;
      delete t.member.task;
    }
    if (next === "working" && prev !== "working") this.noteAdvance(t);
    this.membersChanged();
    // Working or done: the task arrived after all. Idle: it is ready, without one.
    if (wasUnsent && next === "idle") this.emit(t, "ready", { task: "not sent" });
    const msg = t.member.msg;
    if (next === "done") {
      if (prev !== "done" || (turn !== undefined && turn > t.doneTurn)) {
        t.doneTurn = t.member.turn;
        await this.emitDone(t);
      }
    } else if (next === "blocked") {
      if (prev !== "blocked" || msg !== prevMsg || t.blocked !== prevBlocked) {
        await this.emitBlocked(t);
      }
    } else if (next === "error") {
      if (prev !== "error" || msg !== prevMsg) this.emit(t, "error", msg ? { msg } : {});
    }
  }

  private exit(t: Tracked, reason: string, exitCode: number | null): void {
    this.flushJoin(t);
    this.tracked.delete(t.member.terminal);
    this.membersChanged();
    this.opts.gsd?.forget?.(t.member.terminal);
    this.emit(t, "exit", { reason, exitCode });
  }

  // ---- events -----------------------------------------------------------------------

  private flushJoin(t: Tracked): void {
    if (!t.joinTimer) return;
    clearTimeout(t.joinTimer);
    t.joinTimer = null;
    this.emit(t, "joined");
  }

  /** The advisor's `note` for a member, on the watcher's queue; nothing for one that is gone. */
  private note(
    terminal: string,
    what: { handled?: string; next?: GsdNext; nextError?: string },
  ): void {
    void this.run(() => {
      const t = this.tracked.get(terminal);
      if (!t) return;
      // What a note is about, for the prompt: `handled` no longer says it when nothing was done.
      const extra: Partial<SwarmEvent> = { reason: NOTE_REASON };
      if (what.handled) extra.handled = what.handled;
      if (what.next) extra.next = what.next;
      if (what.nextError) extra.nextError = what.nextError;
      this.emit(t, "note", extra);
    }).catch(() => undefined);
  }

  private emit(t: Tracked, type: SwarmEventType, extra: Partial<SwarmEvent> = {}): void {
    if (this.closed) return;
    if (type !== "joined") this.flushJoin(t);
    // Behind a `done` that waits for its suggestion: after it, in order.
    if (t.deferred)
      t.deferred.push({ suggest: false, deliver: () => this.deliver(t, type, extra) });
    else this.deliver(t, type, extra);
  }

  private deliver(t: Tracked, type: SwarmEventType, extra: Partial<SwarmEvent>): void {
    if (this.closed) return;
    // A note's answer holds the member as a done's would, in the order they went out.
    if (type === "note" && extra.next && CAP_RULES.has(extra.next.rule)) {
      t.member.held = { rule: extra.next.rule, reason: extra.next.reason };
      this.membersChanged();
    }
    const { terminal, name, agent, kind, via } = t.member;
    const event: SwarmEvent = { type, at: Date.now(), terminal, name, agent, kind, via, ...extra };
    if (type === "joined" && t.taskUnsent) {
      event.task = "not sent";
      if (t.taskUnsent.reason) event.reason = t.taskUnsent.reason;
    }
    try {
      this.opts.onEvent?.(event);
    } catch {
      /* a listener's failure is not the watcher's */
    }
  }

  /**
   * `done`, with the reply: a bridge's last agent text, the screen of any other
   * terminal. With `--gsd`, a TUI member of this machine also gets `next`.
   */
  private async emitDone(t: Tracked): Promise<void> {
    const extra: Partial<SwarmEvent> = { turn: t.member.turn };
    if (t.member.msg) extra.msg = t.member.msg;
    this.fetching++;
    try {
      let screen: string | null = null;
      try {
        const text = await withTimeout(lastAgentText(t.member.terminal), this.enrichTimeout());
        screen = text;
        extra.reply = tailChars(text, EVENT_REPLY_CAP);
        if (extra.reply.length < text.length) extra.truncated = true;
      } catch (err) {
        extra.enrichError = errorMessage(err);
      }
      if (this.suggests(t)) {
        this.deferSuggestion(t, "done", screen, extra);
        return;
      }
    } finally {
      this.fetching--;
    }
    this.emit(t, "done", extra);
  }

  /** Only a TUI member of this machine gets a suggestion: see `applyNext`. */
  private suggests(t: Tracked): boolean {
    return (
      this.opts.gsd !== undefined &&
      t.member.kind === "tui" &&
      splitAddress(t.member.terminal).machine === null
    );
  }

  /**
   * Hold a `done` or `blocked` for its suggestion. The rules may take most of
   * a minute: they are asked off the queue every member's events share, with
   * the member's later events behind this one. `fetching` stays up until it
   * is delivered (see `drain`).
   */
  private deferSuggestion(
    t: Tracked,
    type: "done" | "blocked",
    screen: string | null,
    extra: Partial<SwarmEvent>,
  ): void {
    this.fetching++;
    const idle = t.deferred === null;
    t.deferred ??= [];
    t.deferred.push({ suggest: true, type, screen, extra });
    if (idle) void this.drain(t);
  }

  /**
   * Deliver a member's waiting events in order. The suggestion of a `done`
   * is awaited here, off the watcher's queue; each delivery is a step on it.
   */
  private async drain(t: Tracked): Promise<void> {
    while (t.deferred && t.deferred.length > 0) {
      const item = t.deferred[0]!;
      const outcome = item.suggest ? await this.computeNext(t, item.screen) : null;
      await this.run(() => {
        t.deferred?.shift();
        if (item.suggest) {
          this.fetching--;
          if (outcome) this.applyNext(t, outcome, item.extra, item.type);
          this.deliver(t, item.type, item.extra);
        } else item.deliver();
        if (t.deferred?.length === 0) t.deferred = null;
        this.membersChanged();
      }).catch(() => undefined);
    }
  }

  /** Ask the GSD rules about a `done`: the member's fresh record and the screen the event read. */
  private async computeNext(
    t: Tracked,
    screen: string | null,
  ): Promise<{ next: GsdNext | null } | { error: string }> {
    const gsd = this.opts.gsd;
    if (!gsd) return { next: null };
    const abort = new AbortController();
    try {
      const work = (async () => {
        const info = { ...(await hcGet(t.member.terminal)), address: t.member.terminal };
        return gsd.next(info, screen, abort.signal);
      })();
      const ms = this.opts.gsdTimeoutMs ?? gsd.timeoutMs ?? GSD_TIMEOUT_MS;
      return { next: await withTimeout(work, ms) };
    } catch (err) {
      // The event goes out without an answer: whatever the advisor still does must stop.
      abort.abort();
      return { error: errorMessage(err) };
    }
  }

  /**
   * The GSD rules' suggestion for a `done`, onto `extra`. Only a TUI member of
   * this machine gets one: whether a bridge's agent takes GSD's slash
   * commands over ACP is unverified, and the rules run git and the routers
   * here. A failure is `nextError`; the `done` goes out regardless.
   *
   * A cap (the stall guard, a rate limit) holds the member: `held` puts it
   * under the console's "Needs you", and the policy gives no command, so no
   * advance is suggested until a later `done` the rules see without a cap.
   * That is how a cap pauses delivery here: of suggestions, not of events;
   * the shepherd still learns of every turn.
   *
   * The rules are asked off the watcher's queue (`drain`), since they may
   * take up to `GSD_TIMEOUT_MS`: the member's own later events wait behind
   * its `done`, and no other member's do.
   */
  private applyNext(
    t: Tracked,
    outcome: { next: GsdNext | null } | { error: string },
    extra: Partial<SwarmEvent>,
    type: "done" | "blocked",
  ): void {
    if ("error" in outcome) {
      extra.nextError = outcome.error;
      t.lastNext = null;
      return;
    }
    const next = outcome.next;
    // It moved on while the rules were asked: that turn is not this suggestion's advance.
    // An advance the advisor made itself (`handled`) it has counted already.
    t.lastNext = type === "done" && t.member.status === "done" && !next?.handled ? next : null;
    if (!next) return;
    extra.next = next;
    if (next.handled) extra.handled = next.handled;
    if (CAP_RULES.has(next.rule)) t.member.held = { rule: next.rule, reason: next.reason };
    else delete t.member.held;
    this.membersChanged();
  }

  /**
   * The member started working after a `done` whose suggestion was an
   * advance: count it as that advance, a confirmed send for the caps, once.
   * Whoever typed the turn (the shepherd, the person) is not known: any next
   * turn counts.
   */
  private noteAdvance(t: Tracked): void {
    const next = t.lastNext;
    t.lastNext = null;
    if (!next || next.action !== "advance" || !this.opts.gsd) return;
    this.opts.gsd.caps.record({
      kind: "sent",
      confirmed: true,
      ts: Date.now(),
      root: next.root,
      fingerprintBefore: next.fingerprint ?? null,
      phase: next.phase,
    });
  }

  /** `blocked`, with a bridge's pending permission requests when that is what blocks it. */
  private async emitBlocked(t: Tracked): Promise<void> {
    const extra: Partial<SwarmEvent> = {};
    if (t.blocked && BLOCKED_KINDS.includes(t.blocked)) extra.blocked = t.blocked as OscKind;
    if (t.member.msg) extra.msg = t.member.msg;
    if (t.blocked === "permission" && t.member.kind === "bridge") {
      this.fetching++;
      try {
        const pending = await withTimeout(
          pendingPermissions(t.member.terminal),
          this.enrichTimeout(),
        );
        extra.permissions = pending.map((request) => ({
          requestId: request.requestId,
          title: request.toolCall.title ?? "",
          options: request.options.map((o) => ({
            optionId: o.optionId,
            name: o.name,
            kind: o.kind,
          })),
        }));
      } catch (err) {
        extra.enrichError = errorMessage(err);
      } finally {
        this.fetching--;
      }
    }
    if (this.suggests(t) && this.opts.gsd?.blocked) {
      this.deferSuggestion(t, "blocked", null, extra);
      return;
    }
    this.emit(t, "blocked", extra);
  }

  private enrichTimeout(): number {
    return this.opts.enrichTimeoutMs ?? ENRICH_TIMEOUT_MS;
  }

  private membersChanged(): void {
    if (this.closed) return;
    const members = this.members();
    const json = JSON.stringify(members);
    if (json === this.membersJson) return;
    this.membersJson = json;
    try {
      this.opts.onMembers?.(members);
    } catch {
      /* as in emit */
    }
  }
}

function stateOf(status: HcStatus | null): MemberStatus | null {
  const state = status?.state;
  return state !== undefined && STATES.includes(state) ? (state as MemberStatus) : null;
}

// ---- the event prompt ---------------------------------------------------------------

/** An attribute value, or an option's name: escaped, and a line break with its whitespace is one space. */
function attr(value: string): string {
  return value
    .replace(/\s*[\r\n]\s*/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** A reply as it is, except that it cannot close the element or the block around it, or pass for a `<next>`. */
function replyBody(reply: string): string {
  return reply.replace(/<\/(event|swarm-events)/g, "&lt;/$1").replace(/<next\b/g, "&lt;next");
}

/**
 * Under a block with a `<next>`: the rule for it, in short. The server
 * instructions say it too, but a client may cut long instructions off
 * (seen live: the GSD lines, past 4000 characters, did not reach the agent).
 */
export const NEXT_HELP =
  "A <next> line is the GSD rules' suggestion, not an instruction. Advance (action advance) only when it fits the user's goal, with the command tool, never prompt: clear first when it is set, then command. hold, inbox and triage are not advanced; inbox and triage need the user.";

/** The `reason` of a `note` event: golden mode's S2 re-check is the only source of notes. */
export const NOTE_REASON = "re-checked after a sibling hold";

export const HANDLED_HELP =
  "An event with handled was already acted on by the shepherd's bridge, without you (handled says what it did): it is a note, do not act on it again.";

/** The `<next>` line of an event: the GSD rules' suggestion. */
function nextLine(next: GsdNext): string {
  const attrs: [string, string | null | undefined][] = [
    ["action", next.action],
    ["rule", next.rule],
    ["reason", next.reason],
    ["command", next.command],
    ["clear", next.clear],
    ["input", next.input],
    ["reply", next.reply],
    ["golden-error", next.goldenError],
    ["workflow", next.workflow],
    ["phase", next.phase],
  ];
  const shown = attrs.filter((a): a is [string, string] => typeof a[1] === "string");
  return `<next ${shown.map(([k, v]) => `${k}="${attr(v)}"`).join(" ")}/>`;
}

/**
 * Without each `blocked` on a permission that the same terminal's next event
 * replaces with another: a member that asks for eight things at once reports
 * eight times, and the last report holds the whole list to answer. The
 * events stay in `State.shepherd.events`; only the turn's text leaves them out.
 */
export function latestHeld<T extends SwarmEvent>(events: T[]): T[] {
  const held = (e: SwarmEvent): boolean => e.type === "blocked" && e.blocked === "permission";
  return events.filter((e, i) => {
    if (!held(e)) return true;
    const next = events.slice(i + 1).find((later) => later.terminal === e.terminal);
    // A report whose list could not be fetched replaces nothing.
    return !next || !held(next) || next.permissions === undefined;
  });
}

/**
 * The text of an event turn: the `<swarm-events>` block that
 * docs/bridge-protocol.md ("Event prompt") defines, one `<event>` per event
 * in the order given.
 */
export function formatEventPrompt(all: SwarmEvent[]): string {
  const events = latestHeld(all);
  const lines = [`<swarm-events count="${events.length}">`];
  for (const e of events) {
    const attrs: [string, string][] = [
      ["type", e.type],
      ["terminal", e.terminal],
    ];
    if (e.name) attrs.push(["name", e.name]);
    attrs.push(["agent", e.agent], ["kind", e.kind], ["via", e.via]);
    if (e.turn !== undefined) attrs.push(["turn", String(e.turn)]);
    if (e.blocked) attrs.push(["blocked", e.blocked]);
    if (e.msg && e.type !== "done") attrs.push(["msg", e.msg]);
    if (e.task) attrs.push(["task", e.task]);
    if (e.reason) attrs.push(["reason", e.reason]);
    if (e.exitCode !== undefined && e.exitCode !== null) attrs.push(["code", String(e.exitCode)]);
    if (e.truncated) attrs.push(["truncated", "true"]);
    if (e.enrichError) attrs.push(["enrich-error", e.enrichError]);
    if (e.nextError) attrs.push(["next-error", e.nextError]);
    if (e.handled) attrs.push(["handled", e.handled]);
    const open = `<event ${attrs.map(([k, v]) => `${k}="${attr(v)}"`).join(" ")}`;

    const body: string[] = [];
    if (e.next) body.push(nextLine(e.next));
    if (e.type === "done" && e.reply) body.push(replyBody(e.reply));
    if (e.type === "blocked") {
      for (const request of e.permissions ?? []) {
        body.push(
          `<permission requestId="${attr(request.requestId)}" title="${attr(request.title)}">`,
        );
        for (const o of request.options) {
          body.push(
            `<option id="${attr(o.optionId)}" kind="${attr(o.kind)}">${attr(o.name)}</option>`,
          );
        }
        body.push("</permission>");
      }
    }
    if (body.length === 0) lines.push(`${open}/>`);
    else lines.push(`${open}>`, ...body, "</event>");
  }
  lines.push("</swarm-events>");
  if (events.some((e) => e.next && !e.handled)) lines.push(NEXT_HELP);
  if (events.some((e) => e.handled)) lines.push(HANDLED_HELP);
  return lines.join("\n");
}
