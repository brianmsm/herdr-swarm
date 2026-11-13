/**
 * The label that makes a running terminal a member of a shepherd, and how
 * its value is read. On a terminal of the shepherd's own machine the value
 * is the shepherd's address (`t5`). On a terminal of another machine that
 * address would name a terminal there, so the value carries where the
 * shepherd runs: `t5@<origin>`.
 */
import os from "node:os";

import { splitAddress } from "./hc.ts";

export const SHEPHERD_LABEL = "herdr.swarm.shepherd";

/** This machine as a shepherd here names it on another machine's terminals: its host name. */
export function originName(): string {
  const raw = process.env.HERDR_SWARM_ORIGIN || os.hostname();
  const name = raw
    .toLowerCase()
    .replace(/\.local$/, "")
    .replace(/[^a-z0-9._-]/g, "-");
  return name || "host";
}

/** The label value that makes `member` a member of the shepherd `me`, a terminal of this machine. */
export function shepherdLabelValue(me: string, member: string): string {
  return splitAddress(member).machine === null ? me : `${me}@${originName()}`;
}

export interface LabelledShepherd {
  /** The shepherd's terminal as this machine addresses it; null when it runs on a machine not reached from here. */
  address: string | null;
  /** The label's value. */
  value: string;
}

/**
 * The shepherd a label value on `member` names, seen from this machine. A
 * bare address is a terminal of the member's own machine; `address@origin`
 * is a terminal of the machine `origin`, which is reachable only when it is
 * this one.
 */
export function labelledShepherd(
  value: string | undefined,
  member: string,
): LabelledShepherd | null {
  if (!value) return null;
  const at = value.lastIndexOf("@");
  if (at > 0) {
    const here = value.slice(at + 1) === originName();
    return { address: here ? value.slice(0, at) : null, value };
  }
  const { machine } = splitAddress(member);
  return { address: machine === null ? value : `${machine}/${value}`, value };
}
