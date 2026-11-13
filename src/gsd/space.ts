/**
 * Space awareness (shepherd DESIGN §7j): every terminal in a herdr space and
 * on a checkout, not just the one being judged.
 *
 * Two sessions conflict through the files, branch and `.planning/` /
 * `.project/` state of the checkout they share, so the **checkout** (git
 * toplevel) is the unit of coordination (S1). The herdr **space** is how the
 * owner organizes work, so it is the unit of display and of monitoring (S5).
 */

import { defaultDeps, type GsdDeps } from "./io.ts";
import { resolve } from "./resolver.ts";
import { isAgent, optedIn, type TerminalView } from "./types.ts";

/**
 * A sibling agent whose status changed this recently is "active": the owner
 * or the agent is working on the shared checkout. The owner reading a
 * finished turn counts too (done -> idle updates the status time).
 */
export const DEFAULT_QUIET_MS = 600_000;

/** The label that pins an opted-in terminal to the branch it was opted in on (S4). */
export const BRANCH_LABEL = "shepherd.branch";

export function argvOf(view: TerminalView): string[] {
  const fg = view.raw.foreground;
  const fgArgv = fg && typeof fg === "object" ? (fg as Record<string, unknown>).argv : undefined;
  const argv = (fgArgv || view.raw.argv || []) as unknown;
  return Array.isArray(argv) ? argv.map(String) : [];
}

/**
 * A Hermes agent (`python …/hermes-agent/hermes …`). It reports no agent
 * status, so the shepherd cannot tell when it is active; it is shown and
 * warned about, never treated as quiet (S2).
 */
export function isHermes(view: TerminalView): boolean {
  return argvOf(view).some((part) => part.slice(part.lastIndexOf("/") + 1) === "hermes");
}

/** Stable space identity: herdr's space id when present (names can repeat), else the name. */
export function spaceKey(view: TerminalView): string {
  return view.labels["herdr.space"] || view.space;
}

/** Current branch of a checkout; "HEAD" when detached; null when unknown. */
export async function checkoutBranch(
  root: string,
  deps: GsdDeps = defaultDeps(),
): Promise<string | null> {
  let out;
  try {
    out = await deps.run(["git", "-C", root, "rev-parse", "--abbrev-ref", "HEAD"], {
      timeoutMs: 5_000,
    });
  } catch {
    return null;
  }
  const branch = out.stdout.trim();
  return out.code === 0 && branch ? branch : null;
}

/** S4: the reason to stop when the checkout left the branch the terminal was opted in on. */
export function branchMoved(view: TerminalView, branch: string | null): string | null {
  const pinned = view.labels[BRANCH_LABEL];
  if (!pinned || branch === null || branch === pinned) return null;
  return (
    `checkout is on \`${branch}\`, but ${view.address} was opted in on \`${pinned}\`; ` +
    `re-run \`shepherd optin ${view.address}\` to accept the new branch`
  );
}

export class Member {
  readonly view: TerminalView;
  readonly root: string | null;

  constructor(view: TerminalView, root: string | null) {
    this.view = view;
    this.root = root;
  }

  get address(): string {
    return this.view.address;
  }

  get hermes(): boolean {
    return isHermes(this.view);
  }

  /** Something that can change the checkout: an agent session or a Hermes process. */
  get driver(): boolean {
    return isAgent(this.view) || this.hermes;
  }
}

export interface Activity {
  member: Member;
  why: string;
  /**
   * Wall-clock time (epoch ms) when this sibling stops counting as active, if
   * it is only active because it changed recently; null when it is active now
   * (working or blocked).
   */
  quietAt: number | null;
}

export type RootOf = (cwd: string) => string | null;
export type AsyncRootOf = (cwd: string) => Promise<string | null> | string | null;

export interface ActiveSiblingOptions {
  /** Epoch ms; defaults to `Date.now()`. */
  now?: number;
  quietMs?: number;
}

/** All live terminals, grouped by space and by checkout. */
export class Workspace {
  readonly members: Member[];
  private readonly byAddress: Map<string, Member>;

  /** `rootOf` maps a cwd to its checkout; `Workspace.create` resolves it with git. */
  constructor(views: TerminalView[], rootOf: RootOf) {
    this.members = views.map((v) => new Member(v, v.cwd ? rootOf(v.cwd) : null));
    this.byAddress = new Map(this.members.map((m) => [m.address, m]));
  }

  /** A workspace whose checkouts come from `rootOf` (by default the resolver, through git). */
  static async create(
    views: TerminalView[],
    rootOf: AsyncRootOf = rootOfCwd(defaultDeps()),
  ): Promise<Workspace> {
    const roots = new Map<string, string | null>();
    for (const v of views) {
      if (v.cwd && !roots.has(v.cwd)) roots.set(v.cwd, await rootOf(v.cwd));
    }
    return new Workspace(views, (cwd) => roots.get(cwd) ?? null);
  }

  member(address: string): Member | null {
    return this.byAddress.get(address) ?? null;
  }

  view(address: string): TerminalView | null {
    return this.byAddress.get(address)?.view ?? null;
  }

  onCheckout(root: string | null, exclude: string | null = null): Member[] {
    if (root === null) return [];
    return this.members.filter((m) => m.root === root && m.address !== exclude);
  }

  inSpace(view: TerminalView): Member[] {
    const key = spaceKey(view);
    return this.members.filter((m) => spaceKey(m.view) === key);
  }

  spaces(): Map<string, Member[]> {
    const out = new Map<string, Member[]>();
    for (const m of this.members) {
      const key = spaceKey(m.view);
      const list = out.get(key);
      if (list) list.push(m);
      else out.set(key, [m]);
    }
    return out;
  }

  /** Spaces with at least one opted-in terminal (S5). */
  watchedSpaceKeys(optinLabel: string, optinValue: string): Set<string> {
    return new Set(
      this.members
        .filter((m) => optedIn(m.view, optinLabel, optinValue))
        .map((m) => spaceKey(m.view)),
    );
  }

  optedOnCheckout(
    root: string | null,
    exclude: string,
    optinLabel: string,
    optinValue: string,
  ): Member[] {
    return this.onCheckout(root, exclude).filter((m) => optedIn(m.view, optinLabel, optinValue));
  }

  /**
   * Another agent session on the same checkout that is working, waiting on
   * the owner, or changed within `quietMs` (S2). Hermes is not included: it
   * reports no activity.
   */
  activeSibling(
    view: TerminalView,
    root: string | null,
    opts: ActiveSiblingOptions = {},
  ): Activity | null {
    const now = opts.now ?? Date.now();
    const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS;
    const found: Activity[] = [];
    for (const m of this.onCheckout(root, view.address)) {
      const v = m.view;
      if (!isAgent(v)) continue;
      if (v.state === "working" || v.state === "blocked") {
        found.push({
          member: m,
          why: `${v.address} (${v.space} / ${v.tab}) is ${v.state} on this checkout`,
          quietAt: null,
        });
        continue;
      }
      if (v.statusMs) {
        const ageMs = now - v.statusMs;
        if (ageMs < quietMs) {
          found.push({
            member: m,
            why:
              `${v.address} (${v.space} / ${v.tab}) was ${v.state || "active"} ` +
              `${Math.trunc(ageMs / 1000)}s ago on this checkout`,
            quietAt: v.statusMs + quietMs,
          });
        }
      }
    }
    if (!found.length) return null;
    // Busy siblings first (no quiet time), then the one that stays active longest.
    found.sort((a, b) => {
      const busy = Number(a.quietAt !== null) - Number(b.quietAt !== null);
      return busy || (b.quietAt ?? 0) - (a.quietAt ?? 0);
    });
    return found[0] ?? null;
  }
}

/** A cwd -> checkout resolver through `resolve` (git, then the workflow markers). */
export function rootOfCwd(deps: GsdDeps = defaultDeps()): (cwd: string) => Promise<string | null> {
  return async (cwd) => (await resolve(cwd, deps)).root;
}

/**
 * A cwd -> checkout resolver that remembers answers (a cwd's toplevel does not change). "No
 * checkout" and a failed lookup are not remembered: the folder may be one after `git init`.
 */
export function cachedRootOf(
  deps: GsdDeps = defaultDeps(),
  rootOf: (cwd: string) => Promise<string | null> = rootOfCwd(deps),
): (cwd: string) => Promise<string | null> {
  const cache = new Map<string, Promise<string | null>>();
  return (cwd) => {
    let hit = cache.get(cwd);
    if (!hit) {
      const asked = (hit = rootOf(cwd));
      cache.set(cwd, asked);
      const forget = (): void => {
        if (cache.get(cwd) === asked) cache.delete(cwd);
      };
      asked.then((root) => root ?? forget(), forget);
    }
    return hit;
  };
}

/** The checkout's directory name, or `-`. */
export function shortRoot(root: string | null): string {
  if (!root) return "-";
  const trimmed = root.length > 1 ? root.replace(/\/+$/, "") : root;
  return trimmed.slice(trimmed.lastIndexOf("/") + 1);
}
