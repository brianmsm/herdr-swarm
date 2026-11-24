#!/usr/bin/env node
// script/claude-inbound.cjs <check|set> <settings.json>: Claude Code's crossSessionInbound,
// for script/install. Prints one line: accept | unset | other:<value> | invalid:<reason>. `set`
// writes "accept" only while the key is unset: an explicit "hold" or "refuse" is the user's own.
// Swarmr's Setup carries the same script (christmas-island/swarmr, SetupManifest.claudeInbound).
const fs = require("node:fs");
const path = require("node:path");
const [mode, given] = process.argv.slice(2);
let file = given;
try {
  file = fs.realpathSync(given); // a dotfiles symlink stays a symlink
} catch {}
let settings = {};
let fileMode = 0o644;
try {
  const text = fs.readFileSync(file, "utf8");
  fileMode = fs.statSync(file).mode & 0o777;
  settings = text.trim() === "" ? {} : JSON.parse(text);
} catch (err) {
  if (err.code !== "ENOENT") {
    console.log(`invalid:${err.message.split("\n")[0]}`);
    process.exit(0);
  }
}
if (settings === null || typeof settings !== "object" || Array.isArray(settings)) {
  console.log("invalid:not a JSON object");
  process.exit(0);
}
const value = settings.crossSessionInbound;
if (value !== undefined) {
  console.log(value === "accept" ? "accept" : `other:${JSON.stringify(value)}`);
  process.exit(0);
}
if (mode !== "set") {
  console.log("unset");
  process.exit(0);
}
settings.crossSessionInbound = "accept";
const tmp = `${file}.${process.pid}.tmp`;
try {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: fileMode });
  fs.renameSync(tmp, file);
} catch (err) {
  fs.rmSync(tmp, { force: true });
  console.log(`invalid:could not write it (${err.code ?? err.message})`);
  process.exit(0);
}
console.log("accept");
