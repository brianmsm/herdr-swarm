import { findOnPath, loadRegistry, type AgentEntry } from "./registry.ts";

export interface AgentStatus extends AgentEntry {
  installed: boolean;
  path: string | null;
}

export function listAgents(): AgentStatus[] {
  return Object.values(loadRegistry())
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => {
      const found = findOnPath(entry.command);
      return { ...entry, installed: found !== null, path: found };
    });
}

export function formatAgents(agents: AgentStatus[]): string {
  const rows = agents.map((a) => [
    a.name,
    a.installed ? "yes" : "no",
    [a.command, ...(a.args ?? [])].join(" "),
    a.installed ? (a.bypassMode ? `bypass mode: ${a.bypassMode}` : "") : (a.install ?? ""),
  ]);
  const header = ["AGENT", "INSTALLED", "COMMAND", "NOTES"];
  const widths = header.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  const line = (cols: string[]): string =>
    cols
      .map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]!)))
      .join("  ")
      .trimEnd();
  return [line(header), ...rows.map(line)].join("\n");
}
