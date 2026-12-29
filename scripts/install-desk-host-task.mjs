#!/usr/bin/env node
/**
 * Logon task: keep Desk host API :6010 up without opening the UI (`nodew.exe` + `preload-windows-hide.cjs`).
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const devRoot = path.resolve(root, "../..");
const { createLimitedHiddenNodeTask, hiddenNodeTaskCommand } = require(
  path.join(devRoot, "Tool", "scripts", "lib", "hidden-schtask.cjs"),
);

const apply = process.argv.includes("--apply");
const TASK = "Dev-Desk-Console-Host";
const legacyWrap = path.join(root, "scripts", "desk-host.cmd");
const server = path.join(root, "host", "server.mjs");

if (!apply) {
  console.log(
    JSON.stringify(
      {
        ok: true,
        dryRun: true,
        task: TASK,
        host: "nodew.exe",
        tr: hiddenNodeTaskCommand(server),
      },
      null,
      2,
    ),
  );
  process.exit(0);
}

if (fs.existsSync(legacyWrap)) {
  try {
    fs.unlinkSync(legacyWrap);
  } catch {
    /* ignore */
  }
}

const created = createLimitedHiddenNodeTask({
  name: TASK,
  scriptAbs: server,
  atLogOn: true,
  executionTimeLimit: "PT0S",
});
console.log(JSON.stringify({ ok: created.ok, task: TASK, ...created }, null, 2));
process.exit(created.ok ? 0 : 1);
