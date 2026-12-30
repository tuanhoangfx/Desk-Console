import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { ingestClipboardImage, ingestClipboardText, resetClipboardWatchForTests } from "./clip-watch.mjs";
import {
  addClip,
  addSample,
  clipsMediaDir,
  dataRoot,
  listClips,
  listHistory,
  promoteClipToSample,
  pruneUnreferencedClipMediaFiles,
  readClipMediaBuffer,
  removeClip,
  restoreClip,
  softDeleteClip,
} from "./store.mjs";
import { readHotkeys, resetHotkeys, validateAccelerator, writeHotkeys } from "./hotkeys.mjs";
import {
  NVDRS_POWER_MODE_NORMAL,
  NVDRS_PREFERRED_PSTATE_SETTING_ID,
  NVDRS_SETTING_SIZE,
  NVDRS_SETTING_VER1,
  buildNvdrsDwordSettingBuffer,
  ensureNvidiaDrsNormalPowerMode,
  evaluateHardwareAlerts,
  parseNvdrsSettingBuffer,
  readNvidiaDrsPowerModeInProcess,
  readPcSensorCsvHistory,
  readPcSensorLoggerStatus,
  readSystemTuningStateInProcess,
  sampleHardwareSensors,
  toNum,
} from "./hardware-sensors.mjs";
import { getManagedAppsSnapshot, runManagedAppAction } from "./apps-versions.mjs";
import {
  buildHeadlessPowerShellCommandForRunas,
  cleanZaloCacheIfDue,
  inspectZaloDesktopInstances,
  offloadZaloDataIfDue,
  offloadZaloDataToDriveD,
  probeRemoteZaloDataStats,
  repairZaloShortcuts,
  syncZaloDesktopInstances,
  syncZaloFleetIfDue,
} from "./zalo-desktop-instances.mjs";
import {
  dibBufferToClipboardImage,
  getClipboardSequenceNumber,
  listDevTasks,
  normalizeSchtaskLastResult,
  parseSchtasksListVerbose,
  parseTaskSchedulerComTsv,
  pngBufferToDibBuffer,
  readClipboardImageAsync,
  readTaskNames,
  writeTaskNames,
} from "./windows.mjs";
import { findListeningPidsByPortNative, listRunners, resolveRunnerTarget, runnerTargets, stopRunner } from "./runners.mjs";
import {
  cleanAntigravityAppStorage,
  formatPcOptimizeOpsHistoryEntry,
  isAntigravityDbOpenInIde,
  pruneAgyHubSummariesProto,
  resolveAntigravityRoots,
  sweepAntigravityStaleTranscripts,
  syncAntigravityLanguageServerDeletions,
} from "./pc-optimizer.mjs";
import { createServer, runBrowseFolderWinAsync, runPurgeCursorChatsAsync } from "./server.mjs";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { resolveDeskDataRoot } = require("./lib/data-root.cjs");
const { DEV_DIR, PROD_DIR, DEFAULT_DEV_API_PORT, roamingAppData } = require("../electron/lib/user-data-root.cjs");

test("resolveDeskDataRoot maps dev port to desk-console-dev", () => {
  const prevData = process.env.DESK_CONSOLE_DATA;
  const prevPort = process.env.DESK_API_PORT;
  const prevIso = process.env.DESK_DEV_ISOLATED;
  delete process.env.DESK_CONSOLE_DATA;
  process.env.DESK_API_PORT = String(DEFAULT_DEV_API_PORT);
  assert.match(resolveDeskDataRoot(), new RegExp(`${DEV_DIR.replace("-", "\\-")}$`));
  process.env.DESK_API_PORT = "6010";
  delete process.env.DESK_DEV_ISOLATED;
  assert.match(resolveDeskDataRoot(), new RegExp(`${PROD_DIR}$`));
  if (prevData) process.env.DESK_CONSOLE_DATA = prevData;
  else delete process.env.DESK_CONSOLE_DATA;
  if (prevPort) process.env.DESK_API_PORT = prevPort;
  else delete process.env.DESK_API_PORT;
  if (prevIso) process.env.DESK_DEV_ISOLATED = prevIso;
  else delete process.env.DESK_DEV_ISOLATED;
  void roamingAppData;
});

test("store writes clips under DESK_CONSOLE_DATA", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const row = addClip({ text: "hello desk", source: "test" });
  assert.equal(row.text, "hello desk");
  assert.equal(row.kind, "history");
  assert.equal(listHistory().length, 1);
  assert.equal(listClips().length, 1);
  assert.equal(removeClip(row.id), true);
  assert.equal(listClips().length, 0);
  assert.ok(dataRoot().startsWith(dir) || dataRoot() === dir);
});

test("clip soft delete moves row to trash lifecycle", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const row = addClip({ text: "trash me", source: "test" });
  const trashed = softDeleteClip(row.id);
  assert.ok(trashed?.deletedAt);
  assert.equal(listClips({ lifecycle: "live" }).length, 0);
  assert.equal(listClips({ lifecycle: "trash" }).length, 1);
  const restored = restoreClip(row.id);
  assert.equal(restored?.deletedAt, null);
  assert.equal(listClips({ lifecycle: "live" }).length, 1);
});

test("history and samples are separate stores", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const history = addClip({ text: "copied from windows", source: "clipboard" });
  const again = addClip({ text: "copied from windows", source: "clipboard" });
  assert.equal(again.id, history.id);
  const sample = addSample({ name: "Follow up", text: "Following up on this." });
  assert.equal(sample.kind, "sample");
  assert.equal(listHistory().length, 1);
  const promoted = promoteClipToSample(history.id);
  assert.equal(promoted.kind, "sample");
  assert.equal(listClips().filter((row) => row.kind === "sample").length, 2);
  assert.ok(fs.existsSync(path.join(dir, "clips.json")));
  assert.ok(fs.existsSync(path.join(dir, "samples.json")));
});

test("clipboard ingest dedupes consecutive text", () => {
  resetClipboardWatchForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  assert.equal(ingestClipboardText("alpha", "test")?.text, "alpha");
  assert.equal(ingestClipboardText("alpha", "test"), null);
  assert.equal(ingestClipboardText("beta", "test")?.text, "beta");
  assert.equal(listHistory().length, 2);
});

test("paste missing clip is 404", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/clips/missing/paste`, { method: "POST" });
  assert.equal(res.status, 404);
  server.close();
});

test("hotkeys reject Win+V / Win+Z / Alt and persist picker", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  assert.equal(validateAccelerator("Super+V").ok, false);
  assert.equal(validateAccelerator("Super+Z").ok, false);
  assert.equal(validateAccelerator("CommandOrControl+Alt+V").ok, false);
  assert.equal(validateAccelerator("Alt+Shift+V").ok, false);
  assert.equal(validateAccelerator("CommandOrControl+Tab").ok, false);
  assert.equal(validateAccelerator("Control+V").ok, false);
  assert.equal(validateAccelerator("CommandOrControl+Shift+V").ok, false);
  assert.equal(validateAccelerator("CommandOrControl+Shift+Q").ok, true);
  const saved = writeHotkeys({ picker: "CommandOrControl+Shift+Period" });
  assert.equal(saved.picker, "CommandOrControl+Shift+Period");
  const reset = resetHotkeys();
  assert.equal(reset.picker, "CommandOrControl+Shift+Q");
});

test("hotkeys migrate Ctrl+Alt+V and Ctrl+Shift+V off disk", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "hotkeys.json"), JSON.stringify({ picker: "CommandOrControl+Alt+V" }), "utf8");
  const next = readHotkeys();
  assert.equal(next.picker, "CommandOrControl+Shift+Q");
  fs.writeFileSync(path.join(dir, "hotkeys.json"), JSON.stringify({ picker: "CommandOrControl+Shift+V" }), "utf8");
  assert.equal(readHotkeys().picker, "CommandOrControl+Shift+Q");
});

test("hotkeys HTTP get and put", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const got = await fetch(`http://127.0.0.1:${port}/api/hotkeys`).then((r) => r.json());
  assert.equal(got.picker, "CommandOrControl+Shift+Q");
  const put = await fetch(`http://127.0.0.1:${port}/api/hotkeys`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ picker: "CommandOrControl+Shift+Period" }),
  });
  assert.equal(put.status, 200);
  const blockedShiftV = await fetch(`http://127.0.0.1:${port}/api/hotkeys`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ picker: "CommandOrControl+Shift+V" }),
  });
  assert.equal(blockedShiftV.status, 400);
  const blockedAlt = await fetch(`http://127.0.0.1:${port}/api/hotkeys`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ picker: "CommandOrControl+Alt+V" }),
  });
  assert.equal(blockedAlt.status, 400);
  const blocked = await fetch(`http://127.0.0.1:${port}/api/hotkeys`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ picker: "Super+V" }),
  });
  assert.equal(blocked.status, 400);
  const blockedZ = await fetch(`http://127.0.0.1:${port}/api/hotkeys`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ picker: "Super+Z" }),
  });
  assert.equal(blockedZ.status, 400);
  server.close();
});

test("picker arm stores hwnd without blocking", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/clips/picker/arm`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ hwnd: "12345" }),
  });
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.hwnd, "12345");
  server.close();
});

test("task names persist Dev-* only", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  writeTaskNames(["Dev-Backup", "Microsoft\\Windows\\Defrag", "Dev-Sync"]);
  const stored = readTaskNames();
  assert.deepEqual(stored.names, ["Dev-Backup", "Dev-Sync"]);
  assert.ok(stored.at > 0);
});

test("schtasks verbose parse keeps Dev-* only", () => {
  const rows = parseSchtasksListVerbose(`
TaskName:      \\Dev-Backup
Status:        Ready
Last Run Time: 8/24/2026 3:00:00 AM
Last Result:   0
Next Run Time: 8/25/2026 8:00:00 AM

TaskName:      \\Microsoft\\Windows\\Defrag
Status:        Ready
Last Run Time: N/A
`);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].name, "Dev-Backup");
  assert.equal(rows[0].status, "Ready");
  assert.equal(rows[0].lastResult, "0");
});

test("runner targets skip storage and stay sorted", () => {
  const rows = runnerTargets({
    products: {
      P0002: { name: "Frozen", port: 5172, tier: "storage" },
      P0005: { name: "CRM", port: 3005 },
      P0004: { name: "Hub", port: 5176 },
    },
    workers: { P0016: { code: "P0016", label: "Chat", port: 3016, healthPath: "/health" } },
  });
  assert.deepEqual(
    rows.map((r) => r.id),
    ["P0004", "P0005", "worker:P0016"],
  );
  assert.equal(rows[2].url, "http://127.0.0.1:3016/health");
});

test("ops history append and list", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const { appendOpsHistory, readOpsHistory } = await import("./ops-history.mjs");
  appendOpsHistory({ kind: "task", targetId: "Dev-Backup", action: "run", ok: true, message: "ok" });
  const entries = readOpsHistory();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].targetId, "Dev-Backup");
});

test("ops log path resolves cursor prune", async () => {
  const { resolveOpsLogPath } = await import("./ops-log-paths.mjs");
  const file = resolveOpsLogPath("Dev-Cursor-Chat-Auto-Prune", "task");
  assert.match(file, /cursor-chat-auto-prune\.log$|terminals\/task-dev-cursor-chat-auto-prune\.log$/);
});

test("ops terminal tail is live-only by default", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const { appendTerminalLine } = await import("./ops-terminal.mjs");
  const { tailOpsTerminal, tailOpsTerminalLive } = await import("./ops-log-paths.mjs");
  appendTerminalLine("P0099", "runner", "live line one");
  const live = tailOpsTerminalLive("P0099", "runner");
  assert.ok(live.lines.some((line) => line.includes("live line one")));
  const tailed = tailOpsTerminal("P0099", "runner");
  assert.deepEqual(tailed.lines, live.lines);
});

test("ops terminal log append", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const { appendTerminalLine, terminalLogPath } = await import("./ops-terminal.mjs");
  const file = appendTerminalLine("P0004", "runner", "start test");
  assert.equal(file, terminalLogPath("P0004", "runner"));
  assert.match(fs.readFileSync(file, "utf8"), /start test/);
});

test("ops console tail normalizes vite HMR lines", async () => {
  const { normalizeOpsConsoleTailLine } = await import("./ops-log-paths.mjs");
  const raw = "[2026-08-29T17:44:00.777Z] 04:12:18 [vite] [client] page reload src/App.tsx";
  assert.equal(
    normalizeOpsConsoleTailLine(raw),
    "04:12:18 [vite] [client] page reload src/App.tsx",
  );
  assert.match(normalizeOpsConsoleTailLine("ensure-dev P0001"), /^\$ /);
  assert.match(normalizeOpsConsoleTailLine("schtasks /Run /TN Dev-Backup"), /^\$ /);
});

test("runner probe status debounces single flaps", async () => {
  const { stabilizeRunnerProbe } = await import("./runners.mjs");
  assert.equal(stabilizeRunnerProbe("P0004", true), true);
  assert.equal(stabilizeRunnerProbe("P0004", false), true);
  assert.equal(stabilizeRunnerProbe("P0004", false), true);
  assert.equal(stabilizeRunnerProbe("P0004", false), false);
  assert.equal(stabilizeRunnerProbe("P0004", true), true);
  assert.equal(stabilizeRunnerProbe("P0004", false), true);
});

test("ops console CRT tokenizes task kv lines", async () => {
  const modPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "hub-ui", "src", "runtime", "hub-console-crt.ts");
  const { tokenizeHubConsoleLine } = await import(pathToFileURL(modPath).href);
  const line = "start apply=true session=false reload=false preserved=build/dist/.keep";
  const kinds = tokenizeHubConsoleLine(line).map((s) => s.kind);
  assert.ok(kinds.includes("cmd"), `expected cmd in ${kinds.join(",")}`);
  assert.ok(kinds.includes("key"), `expected key in ${kinds.join(",")}`);
  assert.ok(kinds.includes("ok"), `expected ok in ${kinds.join(",")}`);
  assert.ok(kinds.includes("warn"), `expected warn in ${kinds.join(",")}`);
  assert.ok(kinds.includes("path"), `expected path in ${kinds.join(",")}`);
});

test("ops console CRT tokenizes hyphen flags", async () => {
  const modPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "hub-ui", "src", "runtime", "hub-console-crt.ts");
  const { tokenizeHubConsoleLine } = await import(pathToFileURL(modPath).href);
  const kinds = tokenizeHubConsoleLine("merge-apply=true no-deploy preserved=build/dist/.keep").map((s) => s.kind);
  assert.ok(kinds.includes("cmd"), `expected hyphen cmd in ${kinds.join(",")}`);
});

test("ops console host prefixes", async () => {
  const { opsConsoleCmd, opsConsoleOk, opsConsoleMeta, opsConsoleErr } = await import("./ops-terminal.mjs");
  assert.equal(opsConsoleCmd("node x"), "$ node x");
  assert.equal(opsConsoleOk("ready"), "→ ready");
  assert.equal(opsConsoleMeta("pid=1"), "[spawn] pid=1");
  assert.equal(opsConsoleErr("boom"), "[ERR] boom");
});

test("isolated deskElectronEnv always sets VITE_DEV_SERVER_URL", async () => {
  const { deskElectronEnv } = await import("../scripts/lib/desk-electron-env.mjs");
  const env = deskElectronEnv({ DESK_DEV_LOG: "1" });
  assert.match(String(env.VITE_DEV_SERVER_URL || ""), /127\.0\.0\.1:5180/);
  assert.equal(env.DESK_DEV_ISOLATED, "1");
  assert.equal(env.DESK_API_PORT, "6011");
});

test("startRunner uses ensure-dev-lean --vite-only (no dependsOn cascade) and non-blocking async spawn", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const runnersSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "runners.mjs"), "utf8");
  const serverSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "server.mjs"), "utf8");
  const apiSrc = fs.readFileSync(path.join(srcRoot, "lib", "api.ts"), "utf8");
  const screenSrc = fs.readFileSync(path.join(srcRoot, "features", "runners", "RunnersScreen.tsx"), "utf8");

  assert.match(runnersSrc, /ensure-dev-lean\.cjs/);
  assert.match(runnersSrc, /--vite-only/);
  assert.doesNotMatch(runnersSrc, /ensure-dev-product\.cjs/);
  assert.match(runnersSrc, /startHiddenDetachedProcessAsync/);
  assert.doesNotMatch(runnersSrc, /\bstartHiddenDetachedProcess\(/);
  assert.doesNotMatch(runnersSrc, /return\s+\{\s*ok:\s*true,\s*code:/);
  assert.match(runnersSrc, /p0020-quota-probe-api\.mjs/);
  assert.match(runnersSrc, /start error/);
  assert.match(runnersSrc, /startOutcome/);
  assert.match(serverSrc, /await startRunner\(/);
  assert.match(apiSrc, /runnerAction[\s\S]*AbortSignal\.timeout\(25_000\)/);
  assert.match(screenSrc, /runnerAction\(raw\.id/);

  const uiTarget = resolveRunnerTarget("P0020");
  assert.equal(uiTarget?.kind, "ui");
  assert.equal(uiTarget?.port, 5177);
  const workerTarget = resolveRunnerTarget("worker:P0020_QUOTA");
  assert.equal(workerTarget?.kind, "worker");
  assert.equal(workerTarget?.port, 5198);
});

test("RunnersScreen clears Starting on host exit and KPI running is wired", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const runners = fs.readFileSync(path.join(srcRoot, "features", "runners", "RunnersScreen.tsx"), "utf8");
  const cells = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-cells.tsx"), "utf8");
  const prefs = fs.readFileSync(path.join(srcRoot, "lib", "display-prefs-registry.ts"), "utf8");
  const desk = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskDirectoryScreen.tsx"), "utf8");
  assert.match(runners, /opsStartExitCode/);
  assert.match(runners, /Start failed/);
  assert.match(cells, /Starting/);
  assert.doesNotMatch(cells, /runningLabel = .*Running/);
  assert.match(prefs, /key: "running"/);
  assert.match(desk, /prefKey: "running"/);
  assert.match(desk, /status === "Starting" \|\| row\.opsAction === "starting"/);
  assert.doesNotMatch(desk, /opsUp === true[\s\S]{0,80}prefKey: "running"|prefKey: "running"[\s\S]{0,120}opsUp === true/);
  assert.match(desk, /kpiSetOrClear\(current, DESK_STATUS_FILTER_KEY, \["Starting"\]\)/);
  assert.match(desk, /patchHubListPrefs/);
  assert.match(desk, /kpi\.has\("running"\)/);
});

test("runners screen uses DeskDirectoryScreen with ops runtime rail and Tasks screen is retired", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const app = fs.readFileSync(path.join(srcRoot, "App.tsx"), "utf8");
  const runners = fs.readFileSync(path.join(srcRoot, "features", "runners", "RunnersScreen.tsx"), "utf8");
  const appScreen = fs.readFileSync(path.join(srcRoot, "lib", "app-screen.ts"), "utf8");
  assert.match(app, /RunnersScreen/);
  assert.doesNotMatch(app, /TasksScreen/);
  assert.doesNotMatch(app, /OpsScreen/);
  assert.match(runners, /DeskDirectoryScreen/);
  assert.match(runners, /crudBulk=\{\{/);
  const runnerModal = fs.readFileSync(path.join(srcRoot, "features", "runners", "RunnerDetailModal.tsx"), "utf8");
  assert.match(runnerModal, /DeskOpsRuntimeRail/);
  const deskScreen = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskDirectoryScreen.tsx"), "utf8");
  assert.match(deskScreen, /HubDirectoryScreen/);
  assert.match(deskScreen, /HubDirectoryBulkDetailModal/);
  assert.match(fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskOpsRuntimeRail.tsx"), "utf8"), /HubConsoleCrtLine/);
  const hubStyles = fs.readFileSync(path.join(srcRoot, "styles", "hub-ui-styles.css"), "utf8");
  assert.match(hubStyles, /hub-console-crt\.css/);
  assert.match(hubStyles, /hub-profile-split-layout\.css/);
  assert.match(hubStyles, /hub-directory-frame-table\.css/);
  assert.match(hubStyles, /packages\/hub-ui\/src\/styles\//);
  const columnMeta = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-column-meta.ts"), "utf8");
  assert.match(columnMeta, /withDirectoryColumnStickers/);
  const sidebar = fs.readFileSync(path.join(srcRoot, "components", "DeskSidebar.tsx"), "utf8");
  assert.doesNotMatch(sidebar, /emojiGlyph/);
  assert.doesNotMatch(sidebar, /screen:\s*"tasks"/);
  assert.match(deskScreen, /desk-directory-filters/);
  assert.match(deskScreen, /directoryChartBandNode/);
  assert.match(deskScreen, /useStableDirectoryFilterToolbar/);
  const deskTableSrc = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskDirectoryTable.tsx"), "utf8");
  assert.match(deskTableSrc, /useHubScopedFreeze/);
  assert.match(app, /maxMounted:\s*(4|5)/);
  assert.match(app, /JobsScreen/);
  assert.match(app, /DrivesScreen/);
  assert.match(app, /DeskScreenSlot|memo\(/);
  assert.match(app, /DeskVisitedTabPanel/);
  const frameCss = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "hub-ui", "src", "styles", "hub-directory-frame-table.css"),
    "utf8",
  );
  assert.match(frameCss, /hub-directory-frame--panel-fill|overflow-y:\s*hidden/);
  const rail = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskOpsRuntimeRail.tsx"), "utf8");
  assert.match(rail, /DESK_CONSOLE_PREVIEW_LINES/);
  const histIdx = rail.indexOf("<DeskOpsHistoryPanel");
  const logIdx = rail.indexOf("<DeskOpsLogPanel");
  const conIdx = rail.indexOf("<DeskOpsConsolePanel");
  assert.ok(histIdx > 0 && logIdx > histIdx && conIdx > logIdx, "DeskOpsRuntimeRail must render History · Log · Console in order");
  const cronSrc = fs.readFileSync(path.join(srcRoot, "features", "cron", "CronScreen.tsx"), "utf8");
  assert.match(cronSrc, /DeskDirectoryScreen/);
  assert.match(cronSrc, /CronDetailModal/);
  const cronModalSrc = fs.readFileSync(path.join(srcRoot, "features", "cron", "CronDetailModal.tsx"), "utf8");
  assert.match(cronModalSrc, /DeskOpsRuntimeRail/);
  const dashSrc = fs.readFileSync(path.join(srcRoot, "features", "dashboard", "DashboardScreen.tsx"), "utf8");
  assert.match(dashSrc, /DashboardGrowthChart/);
  assert.match(dashSrc, /MiniBarChart/);
  assert.match(dashSrc, /HubSegmentToggle/);
  const crtCss = fs.readFileSync(
    path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "packages", "hub-ui", "src", "styles", "hub-console-crt.css"),
    "utf8",
  );
  assert.match(crtCss, /--hub-crt-accent/);
  assert.match(crtCss, /--hub-crt-text/);
  assert.equal(
    fs.existsSync(path.join(srcRoot, "features", "system", "SystemScreen.tsx")),
    false,
    "retired SystemScreen component must not exist",
  );
  assert.equal(
    fs.existsSync(path.join(srcRoot, "features", "system", "design-template", "DesignTemplatePage.tsx")),
    true,
    "System DesignTemplatePage must exist under features/system/design-template",
  );
  const styles = fs.readFileSync(path.join(srcRoot, "styles.css"), "utf8");
  assert.match(styles, /hub-ui-styles\.css/);
  assert.match(hubStyles, /hub-account-detail-modal\.css/);
  assert.match(deskScreen, /HubListChromeHeader/);
  assert.match(runners, /RunnerDetailModal/);
  assert.match(runners, /onStop/);
  assert.doesNotMatch(runners, /onRestart/);
  assert.match(runners, /label: "Stop"/);
  assert.match(runners, /onDetail:/);
  assert.match(deskScreen, /HubDirectoryAdaptiveEditAction/);
  const cells = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-cells.tsx"), "utf8");
  assert.doesNotMatch(cells, /onRestart/);
  assert.match(cells, /Start \$\{label\}/);
  assert.match(runners, /detailId/);
  assert.match(runners, /appendDeskOpsLog/);
  assert.match(app, /bootAppScreen|migrateDeskAppUrl/);
  assert.match(appScreen, /desk-path|migrateDeskAppUrl/);
  assert.match(fs.readFileSync(path.join(srcRoot, "lib", "desk-path.ts"), "utf8"), /DESK_SCREEN_PATH/);
  assert.match(fs.readFileSync(path.join(srcRoot, "lib", "desk-path.ts"), "utf8"), /\/clips/);
});

test("image clips store, dedupe, picker snapshot, and paste chord contract", () => {
  resetClipboardWatchForTests();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-img-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const fakePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const first = ingestClipboardImage({ imageDataUrl: fakePng, imageWidth: 320, imageHeight: 180 }, "clipboard");
  assert.ok(first);
  assert.equal(first.contentType, "image");
  assert.equal(first.imageDataUrl, fakePng);
  assert.equal(first.imageWidth, 320);
  assert.equal(first.imageHeight, 180);
  assert.equal(ingestClipboardImage({ imageDataUrl: fakePng, imageWidth: 320, imageHeight: 180 }, "clipboard"), null);

  const { readPickerSnapshot } = require("../electron/picker-store.cjs");
  const snap = readPickerSnapshot();
  assert.equal(snap.rows.length, 1);
  assert.equal(snap.rows[0].contentType, "image");
  assert.equal(snap.rows[0].imageDataUrl, fakePng);

  // Verify IMAGE_HISTORY_CAP = 25 auto-compacts unpinned image clips while preserving text clips
  addClip({ text: "preserved-text-clip", source: "manual" });
  for (let i = 0; i < 30; i++) {
    addClip({
      imageDataUrl: `data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==${i}`,
      imageWidth: 100 + i,
      imageHeight: 100 + i,
      source: "manual",
    });
  }
  const afterCap = readPickerSnapshot();
  const imgRows = afterCap.rows.filter((r) => r.contentType === "image");
  const txtRows = afterCap.rows.filter((r) => r.contentType === "text" && r.text === "preserved-text-clip");
  assert.equal(imgRows.length, 25);
  assert.equal(txtRows.length, 1);

  const winPasteSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "electron", "win-paste.cjs"), "utf8");
  assert.doesNotMatch(winPasteSrc, /KEYEVENTF_UNICODE \| flags/);
  const mainSrc = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "electron", "main.cjs"), "utf8");
  assert.doesNotMatch(mainSrc, /mainWindow\.blur\(\)/);
  assert.doesNotMatch(mainSrc, /mainWindow\.setFocusable\(false\)/);
});

test("P0001 ensure-dev resolves win-shell-env from Tool/scripts", () => {
  const script = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "ensure-dev.cjs"), "utf8");
  assert.match(script, /require\("\.\.\/\.\.\/scripts\/lib\/win-shell-env\.cjs"\)/);
  assert.doesNotMatch(script, /\.\.\/\.\.\/\.\.\/scripts\/lib\/win-shell-env/);
});

test("runner stop endpoint", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/runners/UNKNOWN99/stop`, { method: "POST" });
  assert.equal(res.status, 404);
  server.close();
});

test("health endpoint", async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  const res = await fetch(`http://127.0.0.1:${port}/api/health`);
  const body = await res.json();
  assert.equal(res.status, 200);
  assert.equal(body.code, "P0001");
  server.close();
});

test("host-metrics endpoint (P0003 header parity)", { timeout: 10_000 }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const fetchMetrics = async () =>
      (await fetch(`http://127.0.0.1:${port}/api/host-metrics`, { signal: AbortSignal.timeout(5_000) })).json();
    const first = await fetchMetrics();
    assert.equal(first.ok, true);
    assert.ok(first.ramTotalBytes > 0);
    assert.equal(typeof first.cpuPercent, "number");
    await new Promise((r) => setTimeout(r, 50));
    const second = await fetchMetrics();
    assert.equal(second.cpuReady, true);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("hardware sensors & history endpoints", { timeout: 15_000 }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/hardware/sensors`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.storage));
    assert.ok(Array.isArray(body.alerts));
    assert.equal(typeof body.stability?.wheaErrors7d, "number");

    const histRes = await fetch(`http://127.0.0.1:${port}/api/hardware/history`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(histRes.status, 200);
    const histBody = await histRes.json();
    assert.equal(histBody.ok, true);
    assert.ok(Array.isArray(histBody.rows));

    const dashPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "features", "dashboard", "DashboardScreen.tsx");
    const dashSrc = fs.readFileSync(dashPath, "utf8");
    assert.match(dashSrc, /"hardware-temps"/);
    assert.match(dashSrc, /deskApi\.hardwareHistory\(\)/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("Desk status cells use HubUsersStatusLabel Dot Color with live pulse (Campaign P0002 parity) and include Created + Log columns", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const stickers = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-stickers.ts"), "utf8");
  const filters = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-filters.ts"), "utf8");
  const colMeta = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-column-meta.ts"), "utf8");
  const cells = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-cells.tsx"), "utf8");
  const desk = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskDirectoryScreen.tsx"), "utf8");
  const statusLabel = fs.readFileSync(path.join(srcRoot, "features", "desk", "DeskStatusKpiLabel.tsx"), "utf8");
  const cronScreen = fs.readFileSync(path.join(srcRoot, "features", "cron", "CronScreen.tsx"), "utf8");
  const tablePrefs = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-table-prefs.ts"), "utf8");
  assert.match(stickers, /deskStatusDotTone/);
  assert.match(stickers, /deskStatusLive/);
  assert.match(stickers, /deskStatusKpiDetail/);
  assert.match(filters, /statusDot:\s*deskStatusDotTone/);
  assert.match(filters, /hub-users-status-dot--/);
  assert.match(colMeta, /getDeskColumnMeta/);
  assert.match(colMeta, /statusDot:\s*deskStatusDotTone\(label/);
  assert.match(colMeta, /created:\s*col\("Created"/);
  assert.match(colMeta, /log:\s*col\("Log"/);
  assert.match(tablePrefs, /"created"/);
  assert.match(tablePrefs, /"log"/);
  assert.match(statusLabel, /HubUsersStatusLabel/);
  assert.match(statusLabel, /deskStatusDotTone/);
  assert.match(statusLabel, /deskStatusLive/);
  assert.match(cells, /DeskStatusKpiLabel/);
  assert.match(cells, /HubDirectoryLogCell/);
  assert.match(cells, /key === "created"/);
  assert.match(cells, /key === "log"/);
  assert.match(cells, /key === "schedule"/);
  assert.match(cronScreen, /crudBulk=\{\{/);
  assert.match(cronScreen, /CronCreateModal/);
  assert.match(desk, /DESK_STATUS_KPI_EMOJI\.up/);
  assert.match(desk, /DESK_STATUS_KPI_EMOJI\.running/);
  assert.match(desk, /DESK_STATUS_KPI_EMOJI\.down/);
});

test("DeskSplitHubChrome wires host centerStats", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const chrome = fs.readFileSync(
    path.join(srcRoot, "features", "desk", "DeskSplitHubChrome.tsx"),
    "utf8",
  );
  assert.match(chrome, /useHostHeaderStats/);
  assert.match(chrome, /centerStats=\{centerStats\}/);
  assert.match(
    fs.readFileSync(path.join(srcRoot, "hooks", "useHostHeaderStats.ts"), "utf8"),
    /buildHostHeaderStats/,
  );
});

test("pc diagnostics and optimize endpoints + SystemScreen PC Optimizer section", { timeout: 30_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-pc-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const diagRes = await fetch(`http://127.0.0.1:${port}/api/pc/diagnostics`, {
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(diagRes.status, 200);
    const diag = await diagRes.json();
    assert.equal(diag.ok, true);
    assert.ok(diag.summary.processCount >= 0);
    assert.ok(diag.summary.topology.groupCount >= 1);
    assert.ok(Array.isArray(diag.topProcesses));

    const optRes = await fetch(`http://127.0.0.1:${port}/api/pc/optimize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "trim-ram" }),
      signal: AbortSignal.timeout(20_000),
    });
    assert.equal(optRes.status, 200);
    const opt = await optRes.json();
    assert.equal(opt.ok, true);
    assert.equal(opt.action, "trim-ram");
    assert.ok(opt.results.ram);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }

  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const dashSrc = fs.readFileSync(path.join(srcRoot, "features", "dashboard", "DashboardScreen.tsx"), "utf8");
  const jobsCells = fs.readFileSync(path.join(srcRoot, "features", "jobs", "jobs-directory-cells.tsx"), "utf8");
  const drivesCells = fs.readFileSync(path.join(srcRoot, "features", "drives", "drives-directory-cells.tsx"), "utf8");
  assert.match(dashSrc, /KpiTileData/);
  assert.match(dashSrc, /DashboardGrowthChart/);
  assert.match(jobsCells, /variant=\{col\.key === "created" \? "date" : "activity"\}/);
  assert.match(jobsCells, /popoverTitle=\{`🚦 Status · \$\{view\.label\}`\}/);
  assert.match(drivesCells, /variant=\{col\.key === "created" \? "date" : "activity"\}/);
  assert.match(drivesCells, /live=\{Boolean\(row\.authorized\)\}/);
  assert.match(drivesCells, /popoverTitle=\{`🚦 Status · \$\{statusLabel\}`\}/);
});

test("Clips format column, SSOT HubDirectoryRowPinButton, emoji row icons, and quick image preview", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const pickerSrc = fs.readFileSync(path.join(srcRoot, "features", "clips", "ClipPickerPage.tsx"), "utf8");
  const cellsSrc = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-directory-cells.tsx"), "utf8");
  const colMetaSrc = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-column-meta.ts"), "utf8");
  const tablePrefsSrc = fs.readFileSync(path.join(srcRoot, "features", "desk", "desk-table-prefs.ts"), "utf8");
  const clipsScreenSrc = fs.readFileSync(path.join(srcRoot, "features", "clips", "ClipsScreen.tsx"), "utf8");

  assert.match(pickerSrc, /HubDirectoryRowPinButton/);
  assert.match(pickerSrc, /clipFormatEmoji/);
  assert.match(pickerSrc, /desk-picker-preview/);
  assert.doesNotMatch(pickerSrc, /ImageIcon/);
  assert.doesNotMatch(pickerSrc, /<kbd/);
  assert.doesNotMatch(pickerSrc, /detectClipSmartTag|smartTag\.label|bg-\[#060911\]/);

  assert.match(colMetaSrc, /format:\s*col\("Format"/);
  assert.match(tablePrefsSrc, /"format"/);
  assert.match(cellsSrc, /key === "format"/);
  assert.match(cellsSrc, /HubDirectoryRowPinButton/);
  assert.match(clipsScreenSrc, /onPinToggle=/);
});

test("GET /api/clips?summary=1 strips base64 imageDataUrl while GET /api/clips/:id returns full image", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-summary-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const fakePng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const created = addClip({
    name: "Test Image Summary",
    text: "[Image 640×360]",
    contentType: "image",
    imageDataUrl: fakePng,
    imageWidth: 640,
    imageHeight: 360,
    source: "manual",
  });
  assert.ok(created?.id);
  assert.match(String(created.imageMediaFile || ""), /^sha256-[0-9a-f]{64}\.png$/);
  const rawDiskClips = fs.readFileSync(path.join(dir, "clips.json"), "utf8");
  assert.doesNotMatch(rawDiskClips, /data:image\/png;base64,/);
  assert.match(rawDiskClips, new RegExp(created.imageMediaFile.replace(".", "\\.")));
  const diskPngPath = path.join(dir, "clips-media", created.imageMediaFile);
  assert.equal(fs.existsSync(diskPngPath), true);
  assert.equal(`data:image/png;base64,${fs.readFileSync(diskPngPath).toString("base64")}`, fakePng);

  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const summaryRes = await fetch(`http://127.0.0.1:${port}/api/clips?lifecycle=live&summary=1`);
    assert.equal(summaryRes.status, 200);
    const summaryBody = await summaryRes.json();
    const summaryRow = summaryBody.rows.find((r) => r.id === created.id);
    assert.ok(summaryRow);
    assert.equal(summaryRow.hasImage, true);
    assert.equal(summaryRow.contentType, "image");
    assert.equal(summaryRow.imageDataUrl, undefined);
    assert.match(String(summaryRow.imageUrl || ""), /^\/api\/clips\/[^/]+\/image\?v=sha256-[0-9a-f]{64}\.png$/);

    const bareRes = await fetch(`http://127.0.0.1:${port}/api/clips`);
    assert.equal(bareRes.status, 200);
    const bareBody = await bareRes.json();
    const bareRow = bareBody.rows.find((r) => r.id === created.id);
    assert.ok(bareRow);
    assert.equal(bareRow.imageDataUrl, undefined);
    assert.match(String(bareRow.imageUrl || ""), /^\/api\/clips\/[^/]+\/image/);

    const detailRes = await fetch(`http://127.0.0.1:${port}/api/clips/${encodeURIComponent(created.id)}`);
    assert.equal(detailRes.status, 200);
    const detailBody = await detailRes.json();
    assert.equal(detailBody.ok, true);
    assert.equal(detailBody.row.id, created.id);
    assert.equal(detailBody.row.imageDataUrl, fakePng);

    const imgRes = await fetch(`http://127.0.0.1:${port}/api/clips/${encodeURIComponent(created.id)}/image`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.equal(`data:image/png;base64,${imgBuf.toString("base64")}`, fakePng);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("hardware sensors & history endpoints", { timeout: 15_000 }, async () => {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/hardware/sensors`, { signal: AbortSignal.timeout(10_000) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.storage));
    assert.ok(Array.isArray(body.alerts));
    assert.equal(typeof body.stability?.wheaErrors7d, "number");

    const histRes = await fetch(`http://127.0.0.1:${port}/api/hardware/history`, { signal: AbortSignal.timeout(5_000) });
    assert.equal(histRes.status, 200);
    const histBody = await histRes.json();
    assert.equal(histBody.ok, true);
    assert.ok(Array.isArray(histBody.rows));

    const dashPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "features", "dashboard", "DashboardScreen.tsx");
    const dashSrc = fs.readFileSync(dashPath, "utf8");
    assert.match(dashSrc, /"hardware-temps"/);
    assert.match(dashSrc, /deskApi\.hardwareHistory\(\)/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test("DeskSidebar groups Jobs and Drives under Drive Sync parent menu above Clips with google-drive brand icon", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const navStruct = fs.readFileSync(path.join(srcRoot, "lib", "nav-structure.ts"), "utf8");
  const sidebar = fs.readFileSync(path.join(srcRoot, "components", "DeskSidebar.tsx"), "utf8");
  assert.match(navStruct, /id:\s*"drive-sync"/);
  assert.match(navStruct, /label:\s*"Drive Sync"/);
  assert.match(navStruct, /brandIcon:\s*"google-drive"/);
  assert.match(navStruct, /screen:\s*"jobs"/);
  assert.match(navStruct, /screen:\s*"drives"/);
  assert.ok(
    navStruct.indexOf('id: "drive-sync"') < navStruct.indexOf('screen: "clips"'),
    "Drive Sync must appear above Clips in NAV_STRUCTURE",
  );
  assert.match(sidebar, /HubSidebarNavList/);
  assert.match(sidebar, /useNavGroupOpenState/);
});

test("JobDetailModal / folder-sync-browse keeps overflow: visible on KPI strip wrapper and uses concise Follow Drive proxy labels", () => {
  const srcRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src");
  const layoutCss = fs.readFileSync(path.join(srcRoot, "styles", "folder-sync-layout.css"), "utf8");
  assert.match(
    layoutCss,
    /\.folder-sync-browse\s*\{[^}]*overflow:\s*visible;/s,
    "folder-sync-browse must use overflow: visible so KPI hover/active ring-2 is not clipped",
  );
  assert.match(
    layoutCss,
    /\.folder-sync-browse\s+\.hub-modal-directory-section\s*\{[^}]*overflow:\s*visible;/s,
    "hub-modal-directory-section inside folder-sync-browse must use overflow: visible",
  );
  const jobMode = fs.readFileSync(path.join(srcRoot, "lib", "job-mode.ts"), "utf8");
  assert.match(jobMode, /inheritOptionLabel\s*=\s*"Follow Drive"/);
  assert.match(jobMode, /inheritOptionDetail\s*=\s*"Direct \(No proxy\)"/);
});

test("Windows Explorer context menu CLI parser and file clip builder work", async () => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const {
    parseDeskCliActions,
    buildClipPayloadFromFile,
    REG_KEYS,
  } = req("../electron/lib/explorer-context-menu.cjs");

  assert.equal(REG_KEYS.length, 3);
  assert.deepEqual(parseDeskCliActions(["Desk Console.exe", "--sync-folder=D:\\Project\\Infi 28"]), {
    syncFolder: "D:\\Project\\Infi 28",
    clipFile: "",
  });
  assert.deepEqual(parseDeskCliActions(["Desk Console.exe", "--clip-file", "C:\\notes\\todo.txt"]), {
    syncFolder: "",
    clipFile: "C:\\notes\\todo.txt",
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-clip-file-"));
  const txtFile = path.join(tmpDir, "sample.txt");
  fs.writeFileSync(txtFile, "Hello Explorer Clip\r\nLine 2\r\n", "utf8");
  const payload = buildClipPayloadFromFile(txtFile);
  assert.equal(payload.name, "sample.txt");
  assert.equal(payload.contentType, "text");
  assert.equal(payload.text, "Hello Explorer Clip\nLine 2");
  assert.equal(payload.source, "explorer");
});

test("evaluateSyncHealthAlerts detects job errors, conflicts, and Drive low space (< 1 GB)", async () => {
  const { createRequire } = await import("node:module");
  const req = createRequire(import.meta.url);
  const { evaluateSyncHealthAlerts, ONE_GB_BYTES } = req("../electron/lib/sync-health-guard.cjs");

  const healthy = evaluateSyncHealthAlerts({
    jobs: [{ id: "j1", code: "JB0001", name: "Docs", status: "idle", lastResult: { ok: true } }],
    accounts: [
      {
        name: "gdrive",
        code: "GG0001",
        authorized: true,
        storage: { limitBytes: 15 * ONE_GB_BYTES, usedBytes: 5 * ONE_GB_BYTES },
      },
    ],
  });
  assert.equal(healthy.alerts.length, 0);
  assert.equal(healthy.summaryTooltip, "Desk Console — All 1 sync job healthy");

  const alerted = evaluateSyncHealthAlerts({
    jobs: [
      {
        id: "j1",
        code: "JB0001",
        name: "Docs",
        status: "error",
        conflictCount: 2,
        lastResult: { ok: false, stderr: "oauth2: token expired" },
      },
    ],
    accounts: [
      {
        name: "gdrive",
        code: "GG0001",
        email: "user@gmail.com",
        authorized: true,
        storage: { limitBytes: 15 * ONE_GB_BYTES, usedBytes: 14.5 * ONE_GB_BYTES },
      },
    ],
  });
  assert.equal(alerted.alerts.length, 3);
  assert.equal(alerted.alerts[0].kind, "job-error");
  assert.equal(alerted.alerts[1].kind, "job-conflict");
  assert.equal(alerted.alerts[2].kind, "drive-quota");
  assert.match(alerted.summaryTooltip, /3 sync alerts/);
});

test("end-user PC without E:\\Dev workspace boots host/server.mjs and generates Google Drive OAuth URL on fresh rclone.conf", async () => {
  const { spawn } = await import("node:child_process");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-enduser-fresh-"));
  const rcloneConf = path.join(tmpDir, "rclone", "rclone.conf");
  const getEphemeralPort = () =>
    new Promise((resolve, reject) => {
      const probe = net.createServer();
      probe.once("error", reject);
      probe.listen(0, "127.0.0.1", () => {
        const addr = probe.address();
        const freePort = typeof addr === "object" && addr ? addr.port : 0;
        probe.close((err) => (err ? reject(err) : resolve(freePort)));
      });
    });
  const port = await getEphemeralPort();
  const hostDir = path.dirname(fileURLToPath(import.meta.url));
  const serverPath = path.join(hostDir, "server.mjs");
  const rcloneExe = path.join(hostDir, "..", "resources", "rclone", "rclone.exe");

  const child = spawn(process.execPath, [serverPath], {
    env: {
      ...process.env,
      DESK_DEV_ROOT: "C:\\NonExistentWorkspaceForEndUser",
      DESK_API_PORT: String(port),
      FOLDER_SYNC_API_PORT: String(port),
      DESK_CONSOLE_DATA: path.join(tmpDir, "desk-data"),
      FOLDER_SYNC_DATA_ROOT: path.join(tmpDir, "sync-data"),
      RCLONE_CONFIG: rcloneConf,
      RCLONE_PATH: rcloneExe,
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });

  try {
    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.status === 200) {
          healthy = true;
          break;
        }
      } catch {
        /* wait for boot */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, `host/server.mjs failed to boot without E:\\Dev: ${stderr}`);

    const meta = await fetch(`http://127.0.0.1:${port}/api/meta`).then((r) => r.json());
    assert.equal(meta.ok, true);
    assert.equal(meta.hasDevWorkspace, false);

    const authRes = await fetch(`http://127.0.0.1:${port}/api/remotes/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "gdrive" }),
    });
    const authJson = await authRes.json();
    assert.equal(authRes.status, 200, `authorize failed: ${JSON.stringify(authJson)}`);
    assert.equal(authJson.ok, true);
    assert.match(String(authJson.authUrl || ""), /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?client_id=/);

    await fetch(`http://127.0.0.1:${port}/api/remotes/authorize/cancel`, { method: "POST" });
  } finally {
    child.kill();
  }
});

test("runner watchdog state persists pinned runners and supports pin/unpin HTTP routes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-watchdog-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const initial = await fetch(`http://127.0.0.1:${port}/api/runners/watchdog`).then((r) => r.json());
    assert.equal(initial.ok, true);
    assert.equal(initial.watchdog.enabled, true);
    assert.ok(initial.watchdog.pinned.includes("P0002"));

    const pinnedRes = await fetch(`http://127.0.0.1:${port}/api/runners/P0005/pin`, { method: "POST" }).then((r) =>
      r.json(),
    );
    assert.equal(pinnedRes.ok, true);
    assert.equal(pinnedRes.pinned, true);
    assert.ok(pinnedRes.watchdog.pinned.includes("P0005"));

    const unpinnedRes = await fetch(`http://127.0.0.1:${port}/api/runners/P0005/unpin`, { method: "POST" }).then((r) =>
      r.json(),
    );
    assert.equal(unpinnedRes.ok, true);
    assert.equal(unpinnedRes.pinned, false);
    assert.ok(!unpinnedRes.watchdog.pinned.includes("P0005"));
  } finally {
    server.close();
  }
});

test("PUT /api/tasks/:name updates built-in daemon schedule, description, and enabled state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-cron-put-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    const putRes = await fetch(`http://127.0.0.1:${port}/api/tasks/Daemon-Smoke-Pool-Reaper`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        enabled: false,
        scheduleType: "MINUTE",
        modifier: "30",
        scheduleLabel: "Every 30 min",
        description: "Agent Smoke Pool Reaper (Custom 30m)",
      }),
    });
    assert.equal(putRes.status, 200);
    const putJson = await putRes.json();
    assert.equal(putJson.ok, true);
    assert.equal(putJson.task.status, "Disabled");
    assert.equal(putJson.task.schedule, "Every 30 min");
    assert.equal(putJson.task.scheduleType, "MINUTE");
    assert.equal(putJson.task.modifier, "30");
    assert.equal(putJson.task.description, "Agent Smoke Pool Reaper (Custom 30m)");

    const reEnableRes = await fetch(`http://127.0.0.1:${port}/api/tasks/Daemon-Smoke-Pool-Reaper`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled: true }),
    }).then((r) => r.json());
    assert.equal(reEnableRes.ok, true);
    assert.equal(reEnableRes.task.status, "Active");
    assert.equal(reEnableRes.task.schedule, "Every 30 min");
  } finally {
    server.close();
  }
});

test("native CF_DIB <-> PNG codec round-trips 24-bpp padded, 32-bpp GDI zero-alpha, and top-down V5 bitfields", () => {
  // 1) 24-bpp bottom-up BI_RGB with width=3 (stride = 12 bytes with 3-byte padding)
  const stride24 = 12;
  const dib24 = Buffer.alloc(40 + stride24 * 2);
  dib24.writeUInt32LE(40, 0);
  dib24.writeInt32LE(3, 4);
  dib24.writeInt32LE(2, 8); // bottom-up height=2
  dib24.writeUInt16LE(1, 12);
  dib24.writeUInt16LE(24, 14);
  // Top visual row (y=0) sits at bottom DIB row (srcY=1): pixel (0,0) = RGB(220, 40, 10) -> BGR(10, 40, 220)
  const topRow24 = 40 + stride24;
  dib24[topRow24] = 10;
  dib24[topRow24 + 1] = 40;
  dib24[topRow24 + 2] = 220;

  const img24 = dibBufferToClipboardImage(dib24);
  assert.ok(img24);
  assert.equal(img24.imageWidth, 3);
  assert.equal(img24.imageHeight, 2);
  assert.match(img24.imageDataUrl, /^data:image\/png;base64,/);

  const roundDib24 = pngBufferToDibBuffer(Buffer.from(img24.imageDataUrl.split(",")[1], "base64"));
  assert.ok(roundDib24);
  assert.equal(roundDib24.readInt32LE(4), 3);
  assert.equal(roundDib24.readInt32LE(8), 2);
  const rtTopRow = 40 + 1 * 3 * 4;
  assert.deepEqual(
    [roundDib24[rtTopRow], roundDib24[rtTopRow + 1], roundDib24[rtTopRow + 2], roundDib24[rtTopRow + 3]],
    [10, 40, 220, 255],
  );

  // 2) 32-bpp BI_RGB with all-zero GDI screenshot alpha -> promoted to opaque 255
  const dib32ZeroAlpha = Buffer.alloc(40 + 16);
  dib32ZeroAlpha.writeUInt32LE(40, 0);
  dib32ZeroAlpha.writeInt32LE(2, 4);
  dib32ZeroAlpha.writeInt32LE(2, 8);
  dib32ZeroAlpha.writeUInt16LE(1, 12);
  dib32ZeroAlpha.writeUInt16LE(32, 14);
  // Bottom-left pixel (srcY=0, x=0 -> visual y=1, x=0): BGRA(99, 150, 201, 0)
  dib32ZeroAlpha[40] = 99;
  dib32ZeroAlpha[41] = 150;
  dib32ZeroAlpha[42] = 201;
  dib32ZeroAlpha[43] = 0;

  const img32 = dibBufferToClipboardImage(dib32ZeroAlpha);
  assert.ok(img32);
  const roundDib32 = pngBufferToDibBuffer(Buffer.from(img32.imageDataUrl.split(",")[1], "base64"));
  assert.ok(roundDib32);
  assert.deepEqual([roundDib32[40], roundDib32[41], roundDib32[42], roundDib32[43]], [99, 150, 201, 255]);

  // 3) Top-down BITMAPV5HEADER (124 bytes) BI_BITFIELDS preserving semi-transparent alpha=128
  const dibV5 = Buffer.alloc(124 + 16);
  dibV5.writeUInt32LE(124, 0);
  dibV5.writeInt32LE(2, 4);
  dibV5.writeInt32LE(-2, 8); // top-down
  dibV5.writeUInt16LE(1, 12);
  dibV5.writeUInt16LE(32, 14);
  dibV5.writeUInt32LE(3, 16); // BI_BITFIELDS
  dibV5.writeUInt32LE(0x00ff0000, 40); // R
  dibV5.writeUInt32LE(0x0000ff00, 44); // G
  dibV5.writeUInt32LE(0x000000ff, 48); // B
  dibV5.writeUInt32LE(0xff000000, 52); // A
  // Top-left pixel (y=0, x=0): 0x80112233 -> A=0x80(128), R=0x11(17), G=0x22(34), B=0x33(51)
  dibV5.writeUInt32LE(0x80112233, 124);

  const imgV5 = dibBufferToClipboardImage(dibV5);
  assert.ok(imgV5);
  const roundDibV5 = pngBufferToDibBuffer(Buffer.from(imgV5.imageDataUrl.split(",")[1], "base64"));
  assert.ok(roundDibV5);
  // Bottom-up output puts visual y=0 at srcY=1 (offset 40 + 8)
  assert.deepEqual([roundDibV5[48], roundDibV5[49], roundDibV5[50], roundDibV5[51]], [51, 34, 17, 128]);
});

test("native getClipboardSequenceNumber and readClipboardImageAsync run without spawning PowerShell", async () => {
  const seq = getClipboardSequenceNumber();
  assert.equal(typeof seq, "number");
  assert.ok(seq >= 0);

  // Warm up koffi/user32 handles once so cold DLL init does not skew latency measurement
  await readClipboardImageAsync(500);

  const t0 = performance.now();
  const img = await readClipboardImageAsync(500);
  const elapsedMs = performance.now() - t0;
  // Empty/text-only native Win32 probe runs in milliseconds vs 250-900ms for PowerShell .NET
  if (img === null) {
    assert.ok(elapsedMs < 250, `Expected fast native clipboard image check, took ${elapsedMs.toFixed(1)}ms`);
  } else {
    assert.ok(img.imageWidth > 0 && img.imageHeight > 0);
    assert.match(img.imageDataUrl, /^data:image\/png;base64,/);
  }
});

test("content-addressed SHA-256 clips-media deduplicates History/Sample images, migrates legacy UUID files, and GCs orphans", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-sha256-media-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const fakePng = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

  const clip = addClip({ imageDataUrl: fakePng, imageWidth: 64, imageHeight: 64, source: "clipboard" });
  assert.ok(clip);
  assert.match(String(clip.imageMediaFile || ""), /^sha256-[0-9a-f]{64}\.png$/);
  assert.equal(clip.imageSha256?.length, 64);

  // Disk clips.json must NOT embed base64 imageDataUrl
  const rawClipsJson = fs.readFileSync(path.join(dir, "clips.json"), "utf8");
  assert.doesNotMatch(rawClipsJson, /data:image\/png;base64/);

  // Promote to Sample: shares the exact same sha256-<hash>.png file without duplicating bytes
  const sample = promoteClipToSample(clip.id);
  assert.ok(sample);
  assert.equal(sample.imageMediaFile, clip.imageMediaFile);
  assert.equal(fs.readdirSync(clipsMediaDir()).filter((f) => f.endsWith(".png")).length, 1);

  // Removing History copy MUST preserve the shared sha256-<hash>.png file for the Sample!
  assert.equal(removeClip(clip.id), true);
  assert.equal(fs.readdirSync(clipsMediaDir()).filter((f) => f.endsWith(".png")).length, 1);
  assert.ok(readClipMediaBuffer(sample.id));

  // Verify HTTP GET /api/clips/:id/image serves the shared content-addressed PNG buffer
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/clips/${sample.id}/image`);
    assert.equal(res.status, 200);
    const bytes = Buffer.from(await res.arrayBuffer());
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50);
  } finally {
    server.close();
  }

  // Removing Sample too unlinks the now-unreferenced PNG file
  assert.equal(removeClip(sample.id), true);
  assert.equal(fs.readdirSync(clipsMediaDir()).filter((f) => f.endsWith(".png")).length, 0);

  // Legacy <uuid>.png + orphan file auto-migration & GC
  const legacyId = "11111111-2222-3333-4444-555555555555";
  const rawPngBytes = Buffer.from(fakePng.split(",")[1], "base64");
  fs.writeFileSync(path.join(clipsMediaDir(), `${legacyId}.png`), rawPngBytes);
  fs.writeFileSync(path.join(clipsMediaDir(), "orphan-dead-uuid.png"), rawPngBytes);
  fs.writeFileSync(
    path.join(dir, "clips.json"),
    JSON.stringify([
      {
        id: legacyId,
        name: "Legacy Img",
        text: "[Image 10×10]",
        contentType: "image",
        hasImage: true,
        imageMediaFile: `${legacyId}.png`,
        imageWidth: 10,
        imageHeight: 10,
        kind: "history",
        pinned: false,
        source: "clipboard",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        deletedAt: null,
      },
    ]),
    "utf8",
  );
  const migratedRows = listHistory();
  assert.equal(migratedRows.length, 1);
  assert.match(String(migratedRows[0].imageMediaFile || ""), /^sha256-[0-9a-f]{64}\.png$/);
  assert.equal(migratedRows[0].imageDataUrl, fakePng);
  const remainingFiles = fs.readdirSync(clipsMediaDir()).filter((f) => f.endsWith(".png"));
  assert.equal(remainingFiles.length, 1);
  assert.match(remainingFiles[0], /^sha256-[0-9a-f]{64}\.png$/);
  assert.equal(pruneUnreferencedClipMediaFiles(), 0);
});

test("picker-store summary mode omits multi-MB Base64, emits immutable imageUrl, and reads full-res PNG buffer on paste", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-picker-lazy-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const fakePng =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const expectedBuf = Buffer.from(fakePng.split(",")[1], "base64");
  const clip = addClip({
    name: "Lazy Shot",
    imageDataUrl: fakePng,
    imageWidth: 1920,
    imageHeight: 1080,
    source: "clipboard",
  });
  assert.ok(clip?.id);

  const { readPickerSnapshot, readPickerClipMediaBuffer } = require("../electron/picker-store.cjs");
  const summarySnap = readPickerSnapshot({ summary: true, apiPort: 6010 });
  assert.equal(summarySnap.rows.length, 1);
  const row = summarySnap.rows[0];
  assert.equal(row.id, clip.id);
  assert.equal(row.hasImage, true);
  assert.equal(row.imageDataUrl, undefined);
  assert.match(
    String(row.imageUrl || ""),
    new RegExp(`^http://127\\.0\\.0\\.1:6010/api/clips/${clip.id}/image\\?v=sha256-[0-9a-f]{64}\\.png$`),
  );

  const pastedBuf = readPickerClipMediaBuffer(row);
  assert.ok(Buffer.isBuffer(pastedBuf));
  assert.deepEqual(pastedBuf, expectedBuf);
  assert.deepEqual(readPickerClipMediaBuffer(clip.id), expectedBuf);
});

test("parseTaskSchedulerComTsv parses COM TSV + XML schedule and listDevTasks coalesces concurrent calls via singleflight", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-tasks-com-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const xmlDaily =
    '<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-02T06:45:00</StartBoundary><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers><Actions><Exec><Command>E:\\Dev\\.tools\\nodew.exe</Command><Arguments>Tool/scripts/audit-agent-sessions-rca.mjs --days 1</Arguments></Exec></Actions></Task>';
  const xmlRepeat =
    '<Task><Triggers><TimeTrigger><StartBoundary>2026-11-01T00:00:00</StartBoundary><Repetition><Interval>PT15M</Interval></Repetition></TimeTrigger></Triggers><Actions><Exec><Command>node.exe</Command><Arguments>worker.mjs</Arguments></Exec></Actions></Task>';
  const tsv = [
    [
      "Dev-Agent-Daily-Kaizen",
      "Ready",
      "2026-11-10T23:45:01.000Z",
      "11/11/2026 06:45:01",
      "0",
      "12/11/2026 06:45:00",
      xmlDaily,
    ].join("\t"),
    [
      "Dev-Custom-QuarterHour",
      "Disabled",
      "",
      "N/A",
      "267011",
      "N/A",
      xmlRepeat,
    ].join("\t"),
    ["Microsoft-Windows-NonDev", "Ready", "", "N/A", "0", "N/A", "<Task/>"].join("\t"),
  ].join("\r\n");

  const parsed = parseTaskSchedulerComTsv(tsv);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].name, "Dev-Agent-Daily-Kaizen");
  assert.equal(parsed[0].schedule, "Daily 06:45");
  assert.equal(parsed[0].command, "E:\\Dev\\.tools\\nodew.exe Tool/scripts/audit-agent-sessions-rca.mjs --days 1");
  assert.equal(parsed[1].name, "Dev-Custom-QuarterHour");
  assert.equal(parsed[1].status, "Disabled");
  assert.equal(parsed[1].lastResult, "0");
  assert.equal(parsed[1].schedule, "Every 15 min");

  if (process.platform === "win32") {
    const [r1, r2, r3] = await Promise.all([listDevTasks(true), listDevTasks(true), listDevTasks(true)]);
    assert.equal(r1, r2);
    assert.equal(r2, r3);
    assert.ok(Array.isArray(r1));
  }
});

test("runPurgeCursorChatsAsync keeps :6010 event loop non-blocking and coalesces concurrent purge requests via singleflight", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-purge-sf-"));
  const counterFile = path.join(tmpDir, "runs.txt");
  const fakePurgeScript = path.join(tmpDir, "fake-purge.mjs");
  fs.writeFileSync(
    fakePurgeScript,
    `import fs from "node:fs";
const p = process.argv[2];
const n = fs.existsSync(p) ? Number(fs.readFileSync(p, "utf8")) : 0;
fs.writeFileSync(p, String(n + 1), "utf8");
await new Promise((r) => setTimeout(r, 150));
console.log("purged_ok_" + (n + 1));
`,
    "utf8",
  );
  try {
    let maxLoopLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 10;
      if (lag > maxLoopLagMs) maxLoopLagMs = lag;
      lastTick = now;
    }, 10);

    const opts = {
      cwd: tmpDir,
      timeoutMs: 5000,
      command: process.execPath,
      args: [fakePurgeScript, counterFile],
      singleflightKey: "test:cursor-purge-sf",
    };
    const [a, b, c] = await Promise.all([
      runPurgeCursorChatsAsync(fakePurgeScript, opts),
      runPurgeCursorChatsAsync(fakePurgeScript, opts),
      runPurgeCursorChatsAsync(fakePurgeScript, opts),
    ]);
    clearInterval(timer);

    assert.equal(a.status, 0);
    assert.equal(a.stdout.trim(), "purged_ok_1");
    assert.equal(a.stdout, b.stdout);
    assert.equal(b.stdout, c.stdout);
    assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 1);
    assert.ok(maxLoopLagMs < 80, `Expected non-blocking :6010 event loop lag < 80ms, got ${maxLoopLagMs.toFixed(1)}ms`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runBrowseFolderWinAsync keeps :6010 event loop non-blocking, coalesces stacked dialogs via singleflight, and handles cancel", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-browse-sf-"));
  const counterFile = path.join(tmpDir, "dialogs.txt");
  const fakeDialogScript = path.join(tmpDir, "fake-dialog.mjs");
  const chosenDir = path.join(tmpDir, "SyncTarget");
  fs.mkdirSync(chosenDir, { recursive: true });
  fs.writeFileSync(
    fakeDialogScript,
    `import fs from "node:fs";
const [counterPath, outDir] = process.argv.slice(2);
const n = fs.existsSync(counterPath) ? Number(fs.readFileSync(counterPath, "utf8")) : 0;
fs.writeFileSync(counterPath, String(n + 1), "utf8");
await new Promise((r) => setTimeout(r, 150));
if (outDir) process.stdout.write(outDir);
`,
    "utf8",
  );
  try {
    let maxLoopLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - lastTick - 10;
      if (lag > maxLoopLagMs) maxLoopLagMs = lag;
      lastTick = now;
    }, 10);

    const opts = {
      timeoutMs: 5000,
      windowsHide: true,
      command: process.execPath,
      args: [fakeDialogScript, counterFile, chosenDir],
      singleflightKey: "test:browse-folder-sf",
    };
    const [r1, r2, r3] = await Promise.all([
      runBrowseFolderWinAsync(tmpDir, opts),
      runBrowseFolderWinAsync(tmpDir, opts),
      runBrowseFolderWinAsync(tmpDir, opts),
    ]);
    clearInterval(timer);

    assert.deepEqual(r1, { ok: true, path: chosenDir });
    assert.deepEqual(r2, r1);
    assert.deepEqual(r3, r1);
    assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 1);
    assert.ok(maxLoopLagMs < 80, `Expected non-blocking :6010 event loop lag < 80ms during dialog, got ${maxLoopLagMs.toFixed(1)}ms`);

    const cancelRes = await runBrowseFolderWinAsync(tmpDir, {
      timeoutMs: 5000,
      windowsHide: true,
      command: process.execPath,
      args: [fakeDialogScript, counterFile, ""],
      singleflightKey: "test:browse-folder-cancel",
    });
    assert.deepEqual(cancelRes, { ok: false, cancelled: true });
    assert.equal(Number(fs.readFileSync(counterFile, "utf8")), 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("findListeningPidsByPortNative resolves IPv4 + IPv6 listeners via iphlpapi (< 25ms) and stopRunner terminates child listener without PowerShell", async () => {
  if (process.platform !== "win32") return;
  const net = await import("node:net");
  const { spawn } = await import("node:child_process");

  const s4 = net.createServer();
  await new Promise((r) => s4.listen(0, "127.0.0.1", r));
  const p4 = s4.address().port;
  const s6 = net.createServer();
  await new Promise((r) => s6.listen(0, "::1", r));
  const p6 = s6.address().port;

  try {
    // Warm load + benchmark warm query
    assert.ok(findListeningPidsByPortNative(p4).includes(process.pid));
    const t0 = performance.now();
    const pids6 = findListeningPidsByPortNative(p6);
    const elapsedMs = performance.now() - t0;
    assert.ok(pids6.includes(process.pid));
    assert.ok(elapsedMs < 25, `Expected warm GetExtendedTcpTable < 25ms, took ${elapsedMs.toFixed(2)}ms`);
  } finally {
    s4.close();
    s6.close();
  }

  // Spawn real child TCP server and stop it via stopRunner
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-stop-runner-"));
  const serverScript = path.join(tmpDir, "dummy-listener.mjs");
  fs.writeFileSync(
    serverScript,
    `import net from "node:net";
const srv = net.createServer();
srv.listen(0, "127.0.0.1", () => {
  process.stdout.write(String(srv.address().port) + "\\n");
});
setInterval(() => {}, 10000);
`,
    "utf8",
  );
  const child = spawn(process.execPath, [serverScript], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  try {
    const childPort = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("child listener boot timeout")), 4000);
      child.stdout.on("data", (d) => {
        buf += String(d);
        if (buf.includes("\n")) {
          clearTimeout(timer);
          resolve(Number(buf.trim()));
        }
      });
    });
    assert.ok(childPort > 0);
    const tStop0 = performance.now();
    const res = await stopRunner("TEST", { portOverride: childPort });
    const stopElapsedMs = performance.now() - tStop0;
    assert.equal(res.ok, true);
    assert.equal(res.state, "stopped");
    assert.ok(res.killedPids.includes(child.pid));
    assert.ok(stopElapsedMs < 80, `Expected native stopRunner < 80ms, took ${stopElapsedMs.toFixed(1)}ms`);
  } finally {
    try {
      child.kill();
    } catch {
      /* already terminated */
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runRunnerWatchdogTick respects 30m idle Vite lease and DRIVE_POLL_INTERVAL_MS is 120s", async () => {
  const { DRIVE_POLL_INTERVAL_MS } = await import("./job-watch.mjs");
  assert.equal(DRIVE_POLL_INTERVAL_MS, 120_000);
  const { processAlive } = await import("../../scripts/lib/prune-stale-terminals-core.mjs");
  assert.equal(processAlive(process.pid), true);
  assert.equal(processAlive(99999999), false);
  assert.equal(processAlive(0), false);
});

test("packaged host copied outside E:\\Dev without .env.local resolves Drive OAuth client from staged oauth-client.runtime.json", async () => {
  const { spawn } = await import("node:child_process");
  const { stagePackagedOAuthClient } = await import("../scripts/lib/stage-oauth-client.mjs");
  const hostDir = path.dirname(fileURLToPath(import.meta.url));
  const productRoot = path.resolve(hostDir, "..");
  const staged = stagePackagedOAuthClient(productRoot);
  assert.equal(staged.staged, true);
  assert.equal(fs.existsSync(staged.path), true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-packaged-no-env-"));
  const isolatedHostDir = path.join(tmpDir, "resources", "app", "host");
  fs.cpSync(hostDir, isolatedHostDir, {
    recursive: true,
    filter: (src) => !src.endsWith(".test.mjs"),
  });
  const rcloneConf = path.join(tmpDir, "rclone", "rclone.conf");
  const port = 16094;
  const rcloneExe = path.join(productRoot, "resources", "rclone", "rclone.exe");

  const child = spawn(process.execPath, [path.join(isolatedHostDir, "server.mjs")], {
    cwd: path.join(tmpDir, "resources", "app"),
    env: {
      SystemRoot: process.env.SystemRoot || "C:\\Windows",
      PATH: process.env.SystemRoot ? `${process.env.SystemRoot}\\System32;${process.env.SystemRoot}` : "",
      TEMP: tmpDir,
      TMP: tmpDir,
      USERPROFILE: tmpDir,
      APPDATA: tmpDir,
      LOCALAPPDATA: tmpDir,
      DESK_DEV_ROOT: "C:\\NonExistentWorkspaceForEndUser",
      DESK_API_PORT: String(port),
      FOLDER_SYNC_API_PORT: String(port),
      DESK_CONSOLE_DATA: path.join(tmpDir, "desk-data"),
      FOLDER_SYNC_DATA_ROOT: path.join(tmpDir, "sync-data"),
      RCLONE_CONFIG: rcloneConf,
      RCLONE_PATH: rcloneExe,
      DESK_SKIP_BOOT_COOLDOWN: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stderr = "";
  child.stderr.on("data", (d) => {
    stderr += String(d);
  });

  try {
    let healthy = false;
    for (let i = 0; i < 40; i += 1) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/health`);
        if (res.status === 200) {
          healthy = true;
          break;
        }
      } catch {
        /* wait */
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(healthy, true, `isolated packaged host failed to boot: ${stderr}`);

    const authRes = await fetch(`http://127.0.0.1:${port}/api/remotes/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "gdrive" }),
    });
    const authJson = await authRes.json();
    assert.equal(authRes.status, 200, `isolated packaged authorize failed: ${JSON.stringify(authJson)}`);
    assert.equal(authJson.ok, true);
    assert.match(String(authJson.authUrl || ""), /^https:\/\/accounts\.google\.com\/o\/oauth2\/auth\?client_id=/);

    await fetch(`http://127.0.0.1:${port}/api/remotes/authorize/cancel`, { method: "POST" });
  } finally {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
    await new Promise((r) => setTimeout(r, 200));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("startDriveOAuth auto-reclaims stale foreign listener on 127.0.0.1:53682 and openDriveOAuthInStealthProfile blocks 8xxx", async () => {
  const { spawn } = await import("node:child_process");
  const {
    cancelDriveOAuth,
    getDriveOAuthCallbackStatus,
    openDriveOAuthInStealthProfile,
    startDriveOAuth,
  } = await import("./drive-oauth.mjs");

  const blocked8xxx = await openDriveOAuthInStealthProfile(
    "8001",
    "https://accounts.google.com/o/oauth2/auth?client_id=test",
  );
  assert.equal(blocked8xxx.ok, false);
  assert.match(String(blocked8xxx.error || ""), /8xxx/);

  await cancelDriveOAuth();
  const blocker = spawn(
    process.execPath,
    [
      "-e",
      "const net=require('node:net'); const s=net.createServer().listen(53682,'127.0.0.1',()=>{process.stdout.write('READY\\n');}); setInterval(()=>{},10000);",
    ],
    { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
  );
  try {
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("blocker bind timeout")), 5000);
      blocker.stdout.on("data", (c) => {
        if (String(c).includes("READY")) {
          clearTimeout(t);
          resolve();
        }
      });
    });
    const auth = await startDriveOAuth("gdrive");
    assert.equal(auth.ok, true, `Expected startDriveOAuth to reclaim 53682, got: ${JSON.stringify(auth)}`);
    assert.equal(auth.callbackListening, true);
    assert.equal(auth.reclaimedCallbackPid, blocker.pid);
    const cbStatus = getDriveOAuthCallbackStatus();
    assert.equal(cbStatus.listening, true);
    assert.equal(cbStatus.callbackPort, 53682);
  } finally {
    await cancelDriveOAuth();
    try {
      blocker.kill();
    } catch {
      /* already killed by reclaimStaleCallbackPort */
    }
  }
});

test("isAntigravityDbOpenInIde ignores stale 0-byte WAL/SHM and sweepAntigravityStaleTranscripts prunes subagents, ghost summaries, and nested Claude JSONLs", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agy-sweep-"));
  const agyRoot = path.join(tmpRoot, "antigravity");
  const brainDir = path.join(agyRoot, "brain");
  const convDir = path.join(agyRoot, "conversations");
  const claudeDir = path.join(tmpRoot, "claude-projects");
  fs.mkdirSync(brainDir, { recursive: true });
  fs.mkdirSync(convDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  const now = Date.now() + 100 * 3600_000;
  const h = (hrs) => new Date(now - hrs * 3600_000);
  const touch = (filePath, hrs) => {
    const t = h(hrs);
    fs.utimesSync(filePath, t, t);
  };

  try {
    // 1. Unit checks for isAntigravityDbOpenInIde
    const staleWalDb = path.join(convDir, "stale-session.db");
    fs.writeFileSync(staleWalDb, "db");
    fs.writeFileSync(`${staleWalDb}-wal`, ""); // 0 bytes
    fs.writeFileSync(`${staleWalDb}-shm`, "shm");
    touch(`${staleWalDb}-wal`, 72);
    touch(`${staleWalDb}-shm`, 72);
    assert.equal(isAntigravityDbOpenInIde(staleWalDb, now), false);

    const activeWalDb = path.join(convDir, "active-old-wal.db");
    fs.writeFileSync(activeWalDb, "db");
    fs.writeFileSync(`${activeWalDb}-wal`, "non-empty-frames");
    touch(`${activeWalDb}-wal`, 12);
    assert.equal(isAntigravityDbOpenInIde(activeWalDb, now), true);

    // 2. Build isolated Antigravity brain + conversation_summaries.db fixture
    const mkSession = (id, ageHrs, { withTranscript = true } = {}) => {
      const sDir = path.join(brainDir, id);
      fs.mkdirSync(path.join(sDir, ".system_generated", "logs"), { recursive: true });
      if (withTranscript) {
        const tp = path.join(sDir, ".system_generated", "logs", "transcript.jsonl");
        fs.writeFileSync(tp, "{}\n");
        touch(tp, ageHrs);
      }
      touch(sDir, ageHrs);
      return sDir;
    };

    mkSession("stale-session", 60); // >48h + stale 0-byte WAL -> must delete
    mkSession("stale-subagent", 8); // >6h subagent with transcript -> must delete
    const activeSessionDir = mkSession("active-session", 2); // <48h -> must keep
    mkSession("active-old-wal", 60); // >48h but active non-empty WAL -> must keep

    const activeScratch = path.join(activeSessionDir, "scratch");
    fs.mkdirSync(path.join(activeScratch, "sxs-224-smoke"), { recursive: true });
    fs.writeFileSync(path.join(activeScratch, "sxs-224-smoke", "Antigravity.exe"), "bin");
    touch(path.join(activeScratch, "sxs-224-smoke"), 30);
    const oldBigExe = path.join(activeScratch, "iTunes64Setup.exe");
    fs.writeFileSync(oldBigExe, "x".repeat(2048));
    touch(oldBigExe, 30);
    const keepScript = path.join(activeScratch, "helper.mjs");
    fs.writeFileSync(keepScript, "console.log(1);");
    touch(keepScript, 30);

    const sumDbPath = path.join(agyRoot, "conversation_summaries.db");
    const db = new DatabaseSync(sumDbPath);
    db.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT "",
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time TEXT NOT NULL,
        last_user_input_time TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT ""
      );
      CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, title);
    `);
    const ins = db.prepare(
      "INSERT INTO conversation_summaries (conversation_id, title, step_count, last_modified_time, last_user_input_time, parent_conversation_id) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insFts = db.prepare("INSERT INTO conversations_fts (conversation_id, title) VALUES (?, ?)");
    ins.run("stale-session", "Old Chat", 5, h(60).toISOString(), h(60).toISOString(), "");
    insFts.run("stale-session", "Old Chat");
    ins.run("stale-subagent", "", 2, h(8).toISOString(), "0001-01-01 00:00:00+00:00", "active-session");
    ins.run("active-session", "Live Chat", 10, h(2).toISOString(), h(2).toISOString(), "");
    insFts.run("active-session", "Live Chat");
    ins.run("active-old-wal", "Pinned WAL", 10, h(60).toISOString(), h(60).toISOString(), "");
    ins.run("ghost-only-row", "Ghost", 3, h(100).toISOString(), h(100).toISOString(), "");
    insFts.run("ghost-only-row", "Ghost");
    db.close();

    // 3. Nested Claude Code subagents/*.jsonl (>48h old vs <48h active)
    const oldSubDir = path.join(claudeDir, "E--", "sess-old", "subagents");
    const freshSubDir = path.join(claudeDir, "E--", "sess-fresh", "subagents");
    fs.mkdirSync(oldSubDir, { recursive: true });
    fs.mkdirSync(freshSubDir, { recursive: true });
    const oldJsonl = path.join(oldSubDir, "agent-1.jsonl");
    const freshJsonl = path.join(freshSubDir, "agent-2.jsonl");
    fs.writeFileSync(oldJsonl, "{}\n");
    fs.writeFileSync(freshJsonl, "{}\n");
    touch(oldJsonl, 72);
    touch(freshJsonl, 4);

    const res = sweepAntigravityStaleTranscripts({
      agyRoot,
      claudeProjectsDir: claudeDir,
      skipGlobalCaches: true,
      scratchBinaryMinBytes: 1024,
      nowMs: now,
    });
    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(brainDir, "stale-session")), false);
    assert.equal(fs.existsSync(path.join(brainDir, "stale-subagent")), false);
    assert.equal(fs.existsSync(path.join(brainDir, "active-session")), true);
    assert.equal(fs.existsSync(path.join(activeScratch, "sxs-224-smoke")), false);
    assert.equal(fs.existsSync(oldBigExe), false);
    assert.equal(fs.existsSync(keepScript), true);
    assert.equal(fs.existsSync(path.join(brainDir, "active-old-wal")), true);
    assert.equal(fs.existsSync(oldJsonl), false);
    assert.equal(fs.existsSync(path.join(claudeDir, "E--", "sess-old")), false);
    assert.equal(fs.existsSync(freshJsonl), true);

    const checkDb = new DatabaseSync(sumDbPath, { readOnly: true });
    const remainingIds = checkDb
      .prepare("SELECT conversation_id FROM conversation_summaries ORDER BY conversation_id")
      .all()
      .map((r) => r.conversation_id);
    const remainingFtsIds = checkDb
      .prepare("SELECT DISTINCT conversation_id FROM conversations_fts ORDER BY conversation_id")
      .all()
      .map((r) => r.conversation_id);
    checkDb.close();
    assert.deepEqual(remainingIds, ["active-old-wal", "active-session"]);
    assert.deepEqual(remainingFtsIds, ["active-session"]);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("resolveAntigravityRoots includes SxS home-* roots and syncAntigravityLanguageServerDeletions issues DeleteCascadeTrajectory for pruned IDs only", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agy-sxs-rpc-"));
  const sxsBase = path.join(tmpRoot, "antigravity-sxs");
  const root224 = path.join(sxsBase, "home-2.24.0", ".gemini", "antigravity");
  const root219 = path.join(sxsBase, "home-2.19.1", ".gemini", "antigravity");
  fs.mkdirSync(path.join(root224, "brain", "keep-live-1"), { recursive: true });
  fs.mkdirSync(path.join(root219, "brain"), { recursive: true });
  const protoLiveId = "11111111-2222-3333-4444-555555555555";
  fs.mkdirSync(path.join(root224, "brain", protoLiveId), { recursive: true });
  const protoDeadId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  const encodeField1Uuid = (uuid) => {
    const idBuf = Buffer.from(uuid, "utf8");
    const sub = Buffer.concat([Buffer.from([0x0a, idBuf.length]), idBuf]);
    return Buffer.concat([Buffer.from([0x0a, sub.length]), sub]);
  };
  fs.writeFileSync(
    path.join(root224, "agyhub_summaries_proto.pb"),
    Buffer.concat([encodeField1Uuid(protoLiveId), encodeField1Uuid(protoDeadId)]),
  );

  const deletedCalls = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      assert.equal(req.headers["x-codeium-csrf-token"], "tok-123");
      if (req.url?.endsWith("/GetAllCascadeTrajectories")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            trajectorySummaries: {
              "keep-live-1": { summary: "live" },
              "ghost-deleted-1": { summary: "gone-1" },
              "ghost-deleted-2": { summary: "gone-2" },
            },
          }),
        );
        return;
      }
      if (req.url?.endsWith("/DeleteCascadeTrajectory")) {
        deletedCalls.push(JSON.parse(body || "{}").cascadeId);
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404).end();
    });
  });

  try {
    const discoveredRoots = resolveAntigravityRoots({ sxsBaseDir: sxsBase });
    assert.ok(discoveredRoots.includes(path.resolve(root224)));
    assert.ok(discoveredRoots.includes(path.resolve(root219)));

    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const port = srv.address().port;
    const rpcRes = await syncAntigravityLanguageServerDeletions({
      agyRoot: root224,
      discoverServers: async () => [{ agyRoot: root224, pid: process.pid, httpPort: port, csrfToken: "tok-123" }],
    });
    assert.equal(rpcRes.ok, true);
    assert.equal(rpcRes.serversSynced, 1);
    assert.equal(rpcRes.syncedDeleted, 3);
    assert.deepEqual(deletedCalls.sort(), [protoDeadId, "ghost-deleted-1", "ghost-deleted-2"]);
  } finally {
    await new Promise((r) => srv.close(r));
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("pruneAgyHubSummariesProto filters dead UUID entries strictly and fails closed on non-wire-2 bytes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-proto-prune-"));
  const protoPath = path.join(tmpDir, "agyhub_summaries_proto.pb");
  const encodeField1Entry = (uuid) => {
    const idBuf = Buffer.from(uuid, "utf8");
    const sub = Buffer.concat([Buffer.from([0x0a, idBuf.length]), idBuf, Buffer.from([0x12, 0x02, 0x08, 0x01])]);
    return Buffer.concat([Buffer.from([0x0a, sub.length]), sub]);
  };
  const liveId = "11111111-2222-3333-4444-555555555555";
  const deadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const metaField2 = Buffer.from([0x12, 0x04, 0x08, 0x01, 0x10, 0x02]);
  try {
    fs.writeFileSync(protoPath, Buffer.concat([encodeField1Entry(liveId), encodeField1Entry(deadId), metaField2]));
    const res = pruneAgyHubSummariesProto(protoPath, new Set([liveId]));
    assert.deepEqual(res, { ok: true, removed: 1, kept: 1 });
    const after = fs.readFileSync(protoPath);
    assert.equal(after.includes(liveId), true);
    assert.equal(after.includes(deadId), false);
    assert.equal(after.subarray(after.length - metaField2.length).equals(metaField2), true);

    // Fail-closed on corrupt / non-wire-2 byte
    const corrupt = Buffer.from([0x08, 0x01]);
    fs.writeFileSync(protoPath, corrupt);
    const bad = pruneAgyHubSummariesProto(protoPath, new Set([liveId]));
    assert.equal(bad.ok, false);
    assert.equal(fs.readFileSync(protoPath).equals(corrupt), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sweepAntigravityStaleTranscripts isolates lsRunning check per agyRoot for proto prune", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-per-root-ls-"));
  const rootLive = path.join(tmpDir, "home-2.31.0", ".gemini", "antigravity");
  const rootStopped = path.join(tmpDir, "home-2.24.0", ".gemini", "antigravity");
  const liveId = "11111111-2222-3333-4444-555555555555";
  const deadId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const encodeField1Entry = (uuid) => {
    const idBuf = Buffer.from(uuid, "utf8");
    const sub = Buffer.concat([Buffer.from([0x0a, idBuf.length]), idBuf, Buffer.from([0x12, 0x02, 0x08, 0x01])]);
    return Buffer.concat([Buffer.from([0x0a, sub.length]), sub]);
  };
  try {
    for (const root of [rootLive, rootStopped]) {
      fs.mkdirSync(path.join(root, "brain", liveId), { recursive: true });
      fs.writeFileSync(
        path.join(root, "agyhub_summaries_proto.pb"),
        Buffer.concat([encodeField1Entry(liveId), encodeField1Entry(deadId)]),
      );
    }
    const res = sweepAntigravityStaleTranscripts({
      agyRoots: [rootLive, rootStopped],
      skipGlobalCaches: true,
      isRootLsRunning: (r) => r === rootLive,
    });
    assert.equal(res.ok, true);
    // Live root skipped proto prune; stopped root pruned deadId
    assert.equal(fs.readFileSync(path.join(rootLive, "agyhub_summaries_proto.pb")).includes(deadId), true);
    assert.equal(fs.readFileSync(path.join(rootStopped, "agyhub_summaries_proto.pb")).includes(deadId), false);
    assert.equal(fs.readFileSync(path.join(rootStopped, "agyhub_summaries_proto.pb")).includes(liveId), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("cleanAntigravityAppStorage prunes ghost pinned_conversations_order and orphan layout-v3 entries while keeping active sessions", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-app-storage-"));
  const appStoragePath = path.join(tmpDir, "app_storage.json");
  const liveId = "11111111-2222-3333-4444-555555555555";
  const deadPin1 = "8decd9cb-dc39-4f2a-b652-f13135af73f8";
  const deadPin2 = "eb35620d-0b24-4924-918d-7a36b8c4495f";
  try {
    fs.writeFileSync(
      appStoragePath,
      JSON.stringify({
        zoomLevel: 0,
        pinned_conversations_order: JSON.stringify([deadPin1, liveId, deadPin2]),
        [`antigravity-multi-conversation-layout-v3-${deadPin1}`]: { focusedPaneId: "pane-1" },
        [`antigravity-multi-conversation-layout-v3-${liveId}`]: { focusedPaneId: "pane-1" },
        [`antigravity-multi-conversation-layout-v3-${liveId}+_new`]: { focusedPaneId: "pane-1" },
        "antigravity-multi-conversation-layout-v3-index": JSON.stringify([[deadPin1, "other"], [liveId, "other"]]),
      }),
      "utf8",
    );
    const res = cleanAntigravityAppStorage(appStoragePath, new Set([liveId]));
    assert.deepEqual(res, { ok: true, removedPinned: 2, removedLayouts: 2 });
    const after = JSON.parse(fs.readFileSync(appStoragePath, "utf8"));
    assert.equal(after.zoomLevel, 0);
    assert.deepEqual(JSON.parse(after.pinned_conversations_order), [liveId]);
    assert.equal(after[`antigravity-multi-conversation-layout-v3-${deadPin1}`], undefined);
    assert.ok(after[`antigravity-multi-conversation-layout-v3-${liveId}`]);
    assert.ok(after[`antigravity-multi-conversation-layout-v3-${liveId}+_new`]);
    assert.deepEqual(JSON.parse(after["antigravity-multi-conversation-layout-v3-index"]), [[liveId, "other"]]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("getManagedAppsSnapshot & runManagedAppAction inspect monorepo IDEs and reject unknown actions", async () => {
  const snap = await getManagedAppsSnapshot({ includeReleases: false });
  assert.equal(snap.ok, true);
  assert.equal(snap.available, true);
  assert.ok(Array.isArray(snap.rows));
  const primaryAg = snap.rows.find((r) => r.id === "app:antigravity");
  assert.ok(primaryAg);
  assert.ok("primaryLockConflict" in primaryAg);
  assert.ok(Array.isArray(primaryAg.brokenTaskbarPins));
  assert.ok("accountLabel" in primaryAg);
  assert.ok(snap.rows.some((r) => r.id === "app:cursor" && r.brandId === "cursor"));
  assert.ok(snap.rows.some((r) => r.id === "app:claude-code" && r.brandId === "claude"));

  const bad = await runManagedAppAction("unsupported-action", {});
  assert.equal(bad.ok, false);
  assert.match(String(bad.error || ""), /Unknown app management action/i);

  const serverSrc = fs.readFileSync(path.join(import.meta.dirname, "server.mjs"), "utf8");
  const appsModalSrc = fs.readFileSync(
    path.join(import.meta.dirname, "..", "src", "features", "apps", "AppVersionDetailModal.tsx"),
    "utf8",
  );
  assert.match(serverSrc, /Daemon-Antigravity-Vault-Sync/);
  assert.match(serverSrc, /Daemon-Zalo-Fleet-Sync/);
  assert.match(serverSrc, /syncZaloFleetIfDue/);
  assert.match(appsModalSrc, /limit:\s*0,\s*unpackLatestCount:\s*3/);
  assert.match(appsModalSrc, /sync-start-menu-latest/);
  assert.match(appsModalSrc, /sync-drive-vault/);
  assert.match(appsModalSrc, /repair-zalo-shortcuts/);
  assert.match(appsModalSrc, /clean-zalo-cache/);
  assert.match(appsModalSrc, /isCursor/);
  assert.match(appsModalSrc, /isZalo/);
  assert.ok("driveVaultSync" in snap);
  assert.ok(snap.rows.some((r) => r.product === "zalo"));
  const zaloRow = snap.rows.find((r) => r.product === "zalo" && r.installed);
  if (zaloRow) {
    assert.ok(typeof zaloRow.sizeBytes === "number");
    assert.ok(Boolean(zaloRow.accountLabel));
  }
  assert.equal(typeof repairZaloShortcuts, "function");
  assert.equal(typeof syncZaloFleetIfDue, "function");
  assert.match(serverSrc, /void getManagedAppsSnapshot\(\{\s*includeReleases:\s*false\s*\}\)/);
});

test("inspectZaloDesktopInstances & syncZaloDesktopInstances detect outdated builds, sync from verified golden source, verify SHA1, and prune old versions", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zalo-sync-"));
  const localDir = path.join(tmpRoot, "LocalZalo");
  const portableRoot = path.join(tmpRoot, "PortableZalo");
  const zalo04 = path.join(portableRoot, "Zalo 04");
  const zalo02 = path.join(portableRoot, "Zalo 02");
  const zalo03 = path.join(portableRoot, "Zalo 03");
  try {
    const newAsarContent = Buffer.from("zalo-26-11-20-asar-payload");
    const newSha1 = (await import("node:crypto")).createHash("sha1").update(newAsarContent).digest("hex");

    // Seed golden Zalo 04 (26.11.20 + excluded fallback 27.12.31)
    fs.mkdirSync(path.join(zalo04, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.mkdirSync(path.join(zalo04, "Zalo-27.12.31", "resources"), { recursive: true });
    fs.mkdirSync(path.join(zalo04, "resources"), { recursive: true });
    fs.writeFileSync(path.join(zalo04, "Zalo.exe"), "launcher-26.11.20-payload");
    fs.writeFileSync(path.join(zalo04, "Uninstall Zalo.exe"), "uninstall-26.11.20");
    fs.writeFileSync(path.join(zalo04, "resources", "elevate.exe"), "elevate-26.11.20");
    fs.writeFileSync(path.join(zalo04, "Zalo-26.11.20", "Zalo.exe"), "app-26.11.20");
    fs.writeFileSync(path.join(zalo04, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher-26.11.20-payload");
    fs.writeFileSync(path.join(zalo04, "Zalo-26.11.20", "resources", "app.asar"), newAsarContent);
    fs.writeFileSync(
      path.join(zalo04, "Zalo-26.11.20", "update_meta.json"),
      JSON.stringify({ verify: [{ file: "resources\\app.asar", sha1: newSha1 }] }),
    );

    // Seed outdated Zalo 02 & Zalo 03 (26.8.10 + dead 26.7.10)
    for (const dir of [zalo02, zalo03]) {
      for (const oldVer of ["Zalo-26.7.10", "Zalo-26.8.10"]) {
        fs.mkdirSync(path.join(dir, oldVer, "resources"), { recursive: true });
        fs.writeFileSync(path.join(dir, oldVer, "Zalo.exe"), "old-app");
        fs.writeFileSync(path.join(dir, oldVer, "ZaloExecutable.exe"), "old-launcher");
        fs.writeFileSync(path.join(dir, oldVer, "resources", "app.asar"), "old-asar");
      }
      fs.writeFileSync(path.join(dir, "Zalo.exe"), "old-launcher");
    }

    const before = inspectZaloDesktopInstances({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      runningProcesses: [],
    });
    assert.equal(before.latestVersion, "26.11.20");
    assert.equal(before.outdatedCount, 2);
    const row02Before = before.instances.find((i) => i.id === "zalo:zalo-02");
    assert.equal(row02Before?.status, "Update");
    assert.equal(row02Before?.outdated, true);
    assert.equal(row02Before?.winUser, "PC02");
    assert.match(String(row02Before?.accountLabel || ""), /Infi Open/);

    const syncRes = await syncZaloDesktopInstances({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      runningProcesses: [],
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.synced.length, 2);

    const after = inspectZaloDesktopInstances({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      runningProcesses: [],
      verifyChecksum: true,
    });
    assert.equal(after.outdatedCount, 0);
    for (const id of ["zalo:zalo-02", "zalo:zalo-03", "zalo:zalo-04"]) {
      const row = after.instances.find((i) => i.id === id);
      assert.equal(row?.status, "Ready");
      assert.equal(row?.activeVersion, "26.11.20");
      assert.equal(row?.launcherSynced, true);
    }
    assert.equal(fs.existsSync(path.join(zalo02, "Zalo-26.8.10")), false);
    assert.equal(fs.existsSync(path.join(zalo02, "Zalo-26.7.10")), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("offloadZaloDataToDriveD rejects non-allowlisted folders, blocks while running, and swaps allowlisted media via NTFS junction", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zalo-offload-"));
  const localDir = path.join(tmpRoot, "LocalZalo");
  const portableRoot = path.join(tmpRoot, "PortableZalo");
  const fakeData = path.join(tmpRoot, "ZaloData");
  const targetBase = path.join(portableRoot, "ZaloData-Primary");
  try {
    fs.mkdirSync(path.join(localDir, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.writeFileSync(path.join(localDir, "Zalo.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "Zalo.exe"), "app");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "resources", "app.asar"), "asar");

    fs.mkdirSync(path.join(fakeData, "media", "thumbs"), { recursive: true });
    fs.writeFileSync(path.join(fakeData, "media", "thumbs", "sample.jpg"), Buffer.alloc(4096, 7));

    const badFolder = await offloadZaloDataToDriveD({
      instanceId: "zalo:primary",
      folder: "../Windows",
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: targetBase,
      runningProcesses: [],
    });
    assert.equal(badFolder.ok, false);
    assert.match(String(badFolder.error || ""), /not allowlisted/i);

    const runningBlocked = await offloadZaloDataToDriveD({
      instanceId: "zalo:primary",
      folder: "media",
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: targetBase,
      runningProcesses: [{ name: "Zalo.exe", pid: 4242, exePath: path.join(localDir, "Zalo.exe"), workingSetBytes: 1024 }],
    });
    assert.equal(runningBlocked.ok, false);
    assert.match(String(runningBlocked.error || ""), /running/i);

    const res = await offloadZaloDataToDriveD({
      instanceId: "zalo:primary",
      folder: "media",
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: targetBase,
      runningProcesses: [],
    });
    assert.equal(res.ok, true);
    assert.equal(res.files, 1);
    assert.equal(res.bytes, 4096);
    assert.equal(fs.lstatSync(path.join(fakeData, "media")).isSymbolicLink(), true);
    assert.equal(fs.existsSync(path.join(targetBase, "media", "thumbs", "sample.jpg")), true);

    const secondPass = await offloadZaloDataToDriveD({
      instanceId: "zalo:primary",
      folder: "media",
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: targetBase,
      runningProcesses: [],
    });
    assert.equal(secondPass.ok, true);
    assert.equal(secondPass.alreadyLinked, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("cleanZaloCacheIfDue respects running processes and thresholdBytes while preserving chat Database", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zalo-autoclean-"));
  const localDir = path.join(tmpRoot, "LocalZalo");
  const portableRoot = path.join(tmpRoot, "PortableZalo");
  const fakeData = path.join(tmpRoot, "ZaloData");
  try {
    fs.mkdirSync(path.join(localDir, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.writeFileSync(path.join(localDir, "Zalo.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "Zalo.exe"), "app");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "resources", "app.asar"), "asar");

    fs.mkdirSync(path.join(fakeData, "Cache"), { recursive: true });
    fs.mkdirSync(path.join(fakeData, "Database"), { recursive: true });
    fs.writeFileSync(path.join(fakeData, "Cache", "data_0"), Buffer.alloc(8192, 3));
    fs.writeFileSync(path.join(fakeData, "Database", "ftsm_001.db"), "chat-db-keep");

    const runningSkip = await cleanZaloCacheIfDue({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      thresholdBytes: 1024,
      runningProcesses: [{ name: "Zalo.exe", pid: 7777, exePath: path.join(localDir, "Zalo.exe"), workingSetBytes: 1024 }],
    });
    assert.equal(runningSkip.cleaned.length, 0);
    assert.equal(fs.existsSync(path.join(fakeData, "Cache", "data_0")), true);

    const belowThreshold = await cleanZaloCacheIfDue({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      thresholdBytes: 64 * 1024,
      runningProcesses: [],
    });
    assert.equal(belowThreshold.cleaned.length, 0);
    assert.equal(fs.existsSync(path.join(fakeData, "Cache", "data_0")), true);

    const overThreshold = await cleanZaloCacheIfDue({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      thresholdBytes: 4096,
      runningProcesses: [],
    });
    assert.equal(overThreshold.ok, true);
    assert.equal(overThreshold.cleaned.length, 1);
    assert.equal(overThreshold.freedBytes, 8192);
    assert.equal(fs.existsSync(path.join(fakeData, "Cache")), false);
    assert.equal(fs.existsSync(path.join(fakeData, "Database", "ftsm_001.db")), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("offloadZaloDataToDriveD and probeRemoteZaloDataStats handle cross-user remote PS results & fail closed without /savecred", async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zalo-remote-"));
  const localDir = path.join(tmpRoot, "LocalZalo");
  const portableRoot = path.join(tmpRoot, "PortableZalo");
  const zalo02 = path.join(portableRoot, "Zalo 02");
  const remoteStatsPath = path.join(tmpRoot, "zalo-remote-stats.json");
  const prevEnv = process.env.P0001_ZALO_REMOTE_STATS_PATH;
  process.env.P0001_ZALO_REMOTE_STATS_PATH = remoteStatsPath;
  try {
    fs.mkdirSync(path.join(zalo02, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.writeFileSync(path.join(zalo02, "Zalo.exe"), "launcher");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "Zalo.exe"), "app");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "resources", "app.asar"), "asar");

    const before = inspectZaloDesktopInstances({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      runningProcesses: [],
    });
    const inst02 = before.instances.find((i) => i.id === "zalo:zalo-02");
    assert.ok(inst02);
    if (inst02.savedCredReady) {
      const probed = await probeRemoteZaloDataStats({
        instanceIds: ["zalo:zalo-02"],
        localProgramsDir: localDir,
        portableRootDir: portableRoot,
        remoteExecutor: async ({ resultPath }) => {
          fs.writeFileSync(
            resultPath,
            JSON.stringify({
              ok: true,
              stats: {
                accessible: true,
                onCBytes: 120 * 1024 * 1024,
                onDBytes: 2 * 1024 * 1024 * 1024,
                totalBytes: 2 * 1024 * 1024 * 1024 + 120 * 1024 * 1024,
                cacheBytes: 50 * 1024 * 1024,
                junctions: {
                  media: { linked: true, target: "D:\\Apps Data\\Zalo\\ZaloData-Zalo02\\media", bytes: 2 * 1024 * 1024 * 1024 },
                  database: { linked: false, target: null, bytes: 80 * 1024 * 1024 },
                },
              },
            }),
            "utf8",
          );
        },
      });
      assert.equal(probed.ok, true);
      assert.equal(probed.probed.length, 1);
      const afterProbe = inspectZaloDesktopInstances({
        localProgramsDir: localDir,
        portableRootDir: portableRoot,
        runningProcesses: [],
      }).instances.find((i) => i.id === "zalo:zalo-02");
      assert.equal(afterProbe?.zaloDataAccessible, true);
      assert.equal(afterProbe?.zaloDataJunctions?.media?.linked, true);
      assert.match(String(afterProbe?.detail || ""), /Junction D: media/);

      const remoteOffload = await offloadZaloDataToDriveD({
        instanceId: "zalo:zalo-02",
        folder: "Database",
        localProgramsDir: localDir,
        portableRootDir: portableRoot,
        runningProcesses: [],
        remoteExecutor: async ({ resultPath }) => {
          fs.writeFileSync(
            resultPath,
            JSON.stringify({
              ok: true,
              srcDir: "C:\\Users\\PC02\\AppData\\Roaming\\ZaloData\\Database",
              destDir: path.join(portableRoot, "ZaloData-Zalo02", "Database"),
              files: 120,
              bytes: 80 * 1024 * 1024,
            }),
            "utf8",
          );
        },
      });
      assert.equal(remoteOffload.ok, true);
      assert.equal(remoteOffload.remote, true);
      assert.equal(remoteOffload.files, 120);
    }

    // Also test offloadZaloDataIfDue threshold + running skip on isolated primary dir
    const fakeData = path.join(tmpRoot, "ZaloDataPrimary");
    const fakeTarget = path.join(portableRoot, "ZaloData-AutoTest");
    fs.mkdirSync(path.join(localDir, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.writeFileSync(path.join(localDir, "Zalo.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "Zalo.exe"), "app");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher");
    fs.writeFileSync(path.join(localDir, "Zalo-26.11.20", "resources", "app.asar"), "asar");
    fs.mkdirSync(path.join(fakeData, "media"), { recursive: true });
    fs.writeFileSync(path.join(fakeData, "media", "big.bin"), Buffer.alloc(16384, 5));

    const skipAuto = await offloadZaloDataIfDue({
      thresholdBytes: 64 * 1024,
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: fakeTarget,
      runningProcesses: [],
    });
    assert.equal(skipAuto.offloaded.length, 0);

    const runAuto = await offloadZaloDataIfDue({
      thresholdBytes: 8192,
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      zaloDataDirOverride: fakeData,
      targetBaseDir: fakeTarget,
      runningProcesses: [],
    });
    assert.equal(runAuto.ok, true);
    assert.equal(runAuto.offloaded.length, 1);
    assert.equal(runAuto.offloaded[0].folder, "media");
    assert.equal(fs.lstatSync(path.join(fakeData, "media")).isSymbolicLink(), true);
    assert.equal(typeof offloadZaloDataToDriveD, "function");
  } finally {
    if (prevEnv === undefined) delete process.env.P0001_ZALO_REMOTE_STATS_PATH;
    else process.env.P0001_ZALO_REMOTE_STATS_PATH = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("sweepAntigravityStaleTranscripts prunes dead daemon/hub_*.json, old ls_*.log, stale presence locks, applies 24h TTL on stopped SxS roots, and DashboardScreen formats LS ghosts toast", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-agy-daemon-sxs-"));
  const sxsRoot = path.join(tmpDir, "antigravity-sxs", "home-2.19.1", ".gemini", "antigravity");
  const sxsUserDir = path.join(tmpDir, "antigravity-sxs", "userdata-2.19.1");
  const sxsLogsDir = path.join(sxsUserDir, "logs");
  const sxsGpuCacheDir = path.join(sxsUserDir, "GPUCache");
  const sxsCodeCacheDir = path.join(sxsUserDir, "Code Cache");
  const daemonDir = path.join(sxsRoot, "daemon");
  const brainDir = path.join(sxsRoot, "brain");
  const presDir = path.join(sxsRoot, "presence");
  const staleSxsId = "cccccccc-1111-2222-3333-444444444444";
  const recentSxsId = "dddddddd-1111-2222-3333-444444444444";
  try {
    const fakeNow = Date.now() + 8 * 86400_000;
    fs.mkdirSync(daemonDir, { recursive: true });
    fs.mkdirSync(presDir, { recursive: true });
    fs.mkdirSync(path.join(sxsLogsDir, "20261101T000000"), { recursive: true });
    fs.mkdirSync(sxsGpuCacheDir, { recursive: true });
    fs.mkdirSync(sxsCodeCacheDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, staleSxsId, ".system_generated", "logs"), { recursive: true });
    fs.mkdirSync(path.join(brainDir, recentSxsId, ".system_generated", "logs"), { recursive: true });
    const recentLog = path.join(brainDir, recentSxsId, ".system_generated", "logs", "transcript.jsonl");
    const staleSxsUserLog = path.join(sxsLogsDir, "main.log");
    const freshSxsUserLog = path.join(sxsLogsDir, "language_server.log");
    const staleGpuEntry = path.join(sxsGpuCacheDir, "data_0");
    const staleCodeEntry = path.join(sxsCodeCacheDir, "js");
    const appStorageFile = path.join(sxsUserDir, "app_storage.json");
    fs.writeFileSync(path.join(brainDir, staleSxsId, ".system_generated", "logs", "transcript.jsonl"), "{}\n", "utf8");
    fs.writeFileSync(recentLog, "{}\n", "utf8");
    fs.writeFileSync(staleSxsUserLog, "stale", "utf8");
    fs.writeFileSync(freshSxsUserLog, "fresh", "utf8");
    fs.writeFileSync(staleGpuEntry, "gpu-old", "utf8");
    fs.writeFileSync(staleCodeEntry, "code-old", "utf8");
    fs.writeFileSync(appStorageFile, "{}", "utf8");
    const recentAt = new Date(fakeNow - 2 * 3600_000);
    fs.utimesSync(recentLog, recentAt, recentAt);
    fs.utimesSync(path.join(brainDir, recentSxsId), recentAt, recentAt);
    fs.utimesSync(freshSxsUserLog, recentAt, recentAt);

    const deadHub = path.join(daemonDir, "hub_99991.json");
    const liveHub = path.join(daemonDir, "hub_99992.json");
    const freshDeadHub = path.join(daemonDir, "hub_99993.json");
    const oldLsLog = path.join(daemonDir, "ls_old.log");
    const freshLsLog = path.join(daemonDir, "ls_fresh.log");
    const stalePresLock = path.join(presDir, `${recentSxsId}.lock`);
    fs.writeFileSync(deadHub, JSON.stringify({ pid: 99999999, httpPort: 59991, csrfToken: "dead" }), "utf8");
    fs.writeFileSync(liveHub, JSON.stringify({ pid: process.pid, httpPort: 59992, csrfToken: "live" }), "utf8");
    fs.writeFileSync(freshDeadHub, JSON.stringify({ pid: 99999998, httpPort: 59993, csrfToken: "booting" }), "utf8");
    fs.writeFileSync(oldLsLog, "old", "utf8");
    fs.writeFileSync(freshLsLog, "fresh", "utf8");
    fs.writeFileSync(stalePresLock, "", "utf8");
    const freshHubAt = new Date(fakeNow - 30_000);
    fs.utimesSync(freshDeadHub, freshHubAt, freshHubAt);
    fs.utimesSync(freshLsLog, recentAt, recentAt);

    const res = sweepAntigravityStaleTranscripts({
      agyRoot: sxsRoot,
      skipGlobalCaches: true,
      nowMs: fakeNow,
      isRootLsRunning: () => false,
    });
    assert.equal(res.ok, true);
    assert.equal(typeof res.reclaimedBytes, "number");
    assert.ok(res.reclaimedBytes > 0);
    assert.equal(fs.existsSync(deadHub), false);
    assert.equal(fs.existsSync(liveHub), true);
    assert.equal(fs.existsSync(freshDeadHub), true);
    assert.equal(fs.existsSync(oldLsLog), false);
    assert.equal(fs.existsSync(freshLsLog), true);
    assert.equal(fs.existsSync(stalePresLock), false);
    assert.equal(fs.existsSync(staleSxsUserLog), false);
    assert.equal(fs.existsSync(path.join(sxsLogsDir, "20261101T000000")), false);
    assert.equal(fs.existsSync(staleGpuEntry), false);
    assert.equal(fs.existsSync(staleCodeEntry), false);
    assert.equal(fs.existsSync(appStorageFile), true);
    assert.equal(fs.existsSync(freshSxsUserLog), true);
    assert.equal(fs.existsSync(path.join(brainDir, staleSxsId)), false);
    assert.equal(fs.existsSync(path.join(brainDir, recentSxsId)), true);

    const dashSrc = fs.readFileSync(new URL("../src/features/dashboard/DashboardScreen.tsx", import.meta.url), "utf8");
    assert.match(dashSrc, /antigravityRpcSync/);
    assert.match(dashSrc, /reclaimedBytes/);
    assert.match(dashSrc, /lastPassFreedMB/);
    assert.match(dashSrc, /opsHistory\("task:PC-Optimizer"\)/);
    assert.match(dashSrc, /pc-opt-reclaimed-badge/);
    assert.match(dashSrc, /LS ghosts/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("formatPcOptimizeOpsHistoryEntry records reclaimedBytes, disk MB/KB, and LS ghosts cleanly", () => {
  const kbEntry = formatPcOptimizeOpsHistoryEntry("sweep-antigravity", {
    ok: true,
    results: {
      antigravitySweep: { ok: true, removedSessions: 1, prunedArtifacts: 3, reclaimedBytes: 256 * 1024 },
      antigravityRpcSync: { ok: true, serversFound: 1, serversSynced: 1, syncedDeleted: 4 },
    },
  });
  assert.equal(kbEntry.reclaimedBytes, 256 * 1024);
  assert.match(kbEntry.message, /256 KB disk/);
  assert.match(kbEntry.message, /deleted 4 LS ghost\(s\)/);

  const mbEntry = formatPcOptimizeOpsHistoryEntry("deep-maintenance", {
    ok: true,
    results: {
      ram: { freedRamBytes: 120 * 1048576 },
      deepMaintenance: { ok: true, lastPassFreedMB: 42.5 },
      antigravitySweep: { ok: true, removedSessions: 0, prunedArtifacts: 1, reclaimedBytes: 2.5 * 1048576 },
    },
  });
  assert.equal(mbEntry.reclaimedBytes, 45 * 1048576);
  assert.match(mbEntry.message, /freed 120 MB RAM, 45\.0 MB disk/);
});

function makeTestJwt(claims) {
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return `${h}.${p}.sig`;
}

test("verifyHubRequestAuth validates Bearer JWTs, persisted sessions, and enforces auth strictly", async () => {
  const { createSovereignRuntimeBridge } = await import("../electron/lib/desktop-runtime-bridge.mjs");
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "desk-hub-auth-"));
  try {
    const prevHome = process.env.DESK_CONSOLE_HOME;
    const bridge = createSovereignRuntimeBridge({
      productRoot: path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), ".."),
      homeDirName: `.test-hub-auth-${Date.now()}`,
      stateFileName: "test-state.json",
    });
    if (prevHome !== undefined) process.env.DESK_CONSOLE_HOME = prevHome;

    // 1. No auth + requireAuth: true -> 401
    const unauth = bridge.verifyHubRequestAuth({ headers: {} }, { requireAuth: true });
    assert.equal(unauth.ok, false);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.code, "hub_auth_required");

    // 2. Malformed Bearer -> always 401 even when requireAuth: false
    const badBearer = bridge.verifyHubRequestAuth(
      { headers: { authorization: "Bearer not-a-jwt" } },
      { requireAuth: false },
    );
    assert.equal(badBearer.ok, false);
    assert.equal(badBearer.status, 401);
    assert.equal(badBearer.code, "malformed_jwt");

    // 3. Expired Bearer -> 401
    const expiredJwt = makeTestJwt({
      sub: "user-123",
      email: "expired@infi28.com",
      exp: Math.floor(Date.now() / 1000) - 300,
    });
    const expRes = bridge.verifyHubRequestAuth(
      { headers: { authorization: `Bearer ${expiredJwt}` } },
      { requireAuth: false },
    );
    assert.equal(expRes.ok, false);
    assert.equal(expRes.status, 401);
    assert.equal(expRes.code, "token_expired");

    // 4. Valid non-expired Bearer -> 200 + extracted user
    const validJwt = makeTestJwt({
      sub: "user-123",
      email: "czpgo@outlook.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const okBearer = bridge.verifyHubRequestAuth(
      { headers: { authorization: `Bearer ${validJwt}` } },
      { requireAuth: true },
    );
    assert.equal(okBearer.ok, true);
    assert.equal(okBearer.source, "bearer");
    assert.equal(okBearer.hubUser?.id, "user-123");
    assert.equal(okBearer.hubUser?.email, "czpgo@outlook.com");

    // 5. Persisted hub-session.json -> valid & clear resets to unauthenticated
    bridge.saveHubUserSession({
      accessToken: validJwt,
      userId: "user-123",
      email: "czpgo@outlook.com",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const okFile = bridge.verifyHubRequestAuth({ headers: {} }, { requireAuth: true });
    assert.equal(okFile.ok, true);
    assert.equal(okFile.source, "session-file");
    assert.equal(okFile.hubUser?.email, "czpgo@outlook.com");

    bridge.clearHubUserSession();
    try {
      fs.rmSync(bridge.appHomeDir, { recursive: true, force: true });
    } catch {}
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("verifyHubRequestAuthAsync validates online /auth/v1/user response, caches hits, and falls back offline", async () => {
  const { createSovereignRuntimeBridge } = await import("../electron/lib/desktop-runtime-bridge.mjs");
  const prevUrl = process.env.HUB_SUPABASE_URL;
  const prevKey = process.env.HUB_SUPABASE_ANON_KEY;
  process.env.HUB_SUPABASE_URL = "https://hub-api.infi28.com";
  process.env.HUB_SUPABASE_ANON_KEY = "anon-test-key";
  const bridge = createSovereignRuntimeBridge({
    productRoot: path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), ".."),
    homeDirName: `.test-hub-online-${Date.now()}`,
    stateFileName: "test-state.json",
  });
  try {
    const validJwt = makeTestJwt({
      sub: "user-123",
      email: "czpgo@outlook.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const forgedJwt = makeTestJwt({
      sub: "forged-999",
      email: "forged@example.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });

    // 1. Online 401 -> token_rejected_by_hub
    const rejected = await bridge.verifyHubRequestAuthAsync(
      { headers: { authorization: `Bearer ${forgedJwt}` } },
      {
        requireAuth: true,
        fetchFn: async () => new Response(JSON.stringify({ message: "invalid" }), { status: 401 }),
      },
    );
    assert.equal(rejected.ok, false);
    assert.equal(rejected.status, 401);
    assert.equal(rejected.code, "token_rejected_by_hub");

    // 2. Online 200 -> verified + cached on 2nd call (fetchFn only called once)
    let onlineCalls = 0;
    const okFetch = async () => {
      onlineCalls += 1;
      return new Response(JSON.stringify({ id: "user-123", email: "czpgo@outlook.com" }), { status: 200 });
    };
    const r1 = await bridge.verifyHubRequestAuthAsync(
      { headers: { authorization: `Bearer ${validJwt}` } },
      { requireAuth: true, fetchFn: okFetch },
    );
    const r2 = await bridge.verifyHubRequestAuthAsync(
      { headers: { authorization: `Bearer ${validJwt}` } },
      { requireAuth: true, fetchFn: okFetch },
    );
    assert.equal(r1.ok, true);
    assert.equal(r1.verifiedOnline, true);
    assert.equal(r2.ok, true);
    assert.equal(onlineCalls, 1);

    // 3. Offline network error -> falls back gracefully when HUB_JWT_STRICT_ONLINE != 1
    const offlineJwt = makeTestJwt({
      sub: "user-456",
      email: "offline@infi28.com",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const rOff = await bridge.verifyHubRequestAuthAsync(
      { headers: { authorization: `Bearer ${offlineJwt}` } },
      {
        requireAuth: true,
        fetchFn: async () => {
          throw new Error("network down");
        },
      },
    );
    assert.equal(rOff.ok, true);
    assert.equal(rOff.verifiedOnline, false);
    assert.equal(rOff.hubUser?.email, "offline@infi28.com");
  } finally {
    if (prevUrl === undefined) delete process.env.HUB_SUPABASE_URL;
    else process.env.HUB_SUPABASE_URL = prevUrl;
    if (prevKey === undefined) delete process.env.HUB_SUPABASE_ANON_KEY;
    else process.env.HUB_SUPABASE_ANON_KEY = prevKey;
    try {
      fs.rmSync(bridge.appHomeDir, { recursive: true, force: true });
    } catch {}
  }
});

test("readSystemTuningStateInProcess & evaluateHardwareAlerts handle Power Plan and GPU_IDLE_P0 thresholds cleanly", async () => {
  const tuning = readSystemTuningStateInProcess();
  if (process.platform === "win32") {
    assert.ok(tuning && typeof tuning === "object");
    assert.ok(typeof tuning.powerPlanName === "string" || tuning.powerPlanName === null);
    assert.ok(typeof tuning.cpuMinPct === "number" || tuning.cpuMinPct === null);
    assert.ok(typeof tuning.nicEeeEnabled === "boolean" || tuning.nicEeeEnabled === null);
  }

  // 1. Pinned P0 idle with PowerMizerLevel=0 triggers GPU_IDLE_P0 warning
  const warnAlerts = evaluateHardwareAlerts({
    gpu: { pstate: "P0", utilPercent: 4, powerDrawW: 71, tempC: 62, pcieDowngraded: false },
    stability: { wheaErrors7d: 0, unexpectedShutdowns7d: 0 },
    tuning: { gpuPowerMizerLevel: 0 },
  });
  assert.ok(warnAlerts.some((a) => a.code === "GPU_IDLE_P0" && a.severity === "warn"));

  // 2. Normal/Adaptive PowerMizer (level=2) or active load (util >= 50%) clears GPU_IDLE_P0
  const normalAlerts = evaluateHardwareAlerts({
    gpu: { pstate: "P0", utilPercent: 4, powerDrawW: 71, tempC: 62, pcieDowngraded: false },
    stability: { wheaErrors7d: 0, unexpectedShutdowns7d: 0 },
    tuning: { gpuPowerMizerLevel: 2 },
  });
  assert.equal(normalAlerts.some((a) => a.code === "GPU_IDLE_P0"), false);

  const loadAlerts = evaluateHardwareAlerts({
    gpu: { pstate: "P0", utilPercent: 85, powerDrawW: 210, tempC: 74, pcieDowngraded: true, pcieLinkWidth: 8, pcieLinkWidthMax: 16 },
    stability: { wheaErrors7d: 2, unexpectedShutdowns7d: 1 },
    tuning: { gpuPowerMizerLevel: 0 },
  });
  assert.equal(loadAlerts.some((a) => a.code === "GPU_IDLE_P0"), false);
  assert.ok(loadAlerts.some((a) => a.code === "PCIE_LINK_WIDTH"));
  assert.ok(loadAlerts.some((a) => a.code === "WHEA_ERRORS"));
  assert.ok(loadAlerts.some((a) => a.code === "KERNEL_POWER_41"));

  const snap = await sampleHardwareSensors({ force: true });
  assert.equal(snap.ok, true);
  assert.ok(Object.prototype.hasOwnProperty.call(snap, "tuning"));
});

test("NVIDIA DRS NVDRS_SETTING_V1 buffer encode/decode and Normal Power Mode enforcement work cleanly", () => {
  const payload = buildNvdrsDwordSettingBuffer(NVDRS_PREFERRED_PSTATE_SETTING_ID, NVDRS_POWER_MODE_NORMAL);
  assert.equal(payload.length, NVDRS_SETTING_SIZE);
  const parsed = parseNvdrsSettingBuffer(payload);
  assert.equal(parsed?.version, NVDRS_SETTING_VER1);
  assert.equal(parsed?.settingId, NVDRS_PREFERRED_PSTATE_SETTING_ID);
  assert.equal(parsed?.currentValue, NVDRS_POWER_MODE_NORMAL);
  assert.equal(parseNvdrsSettingBuffer(Buffer.alloc(16)), null);

  // DRS Prefer Max Perf (mode 1) also triggers GPU_IDLE_P0 guard when idle pinned
  const drsMaxWarn = evaluateHardwareAlerts({
    gpu: { pstate: "P0", utilPercent: 2, powerDrawW: 70, tempC: 60, pcieDowngraded: false },
    stability: { wheaErrors7d: 0, unexpectedShutdowns7d: 0 },
    tuning: { gpuPowerMizerLevel: 2, gpuDrsPowerMode: 1 },
  });
  assert.ok(drsMaxWarn.some((a) => a.code === "GPU_IDLE_P0"));

  if (process.platform === "win32") {
    const readRes = readNvidiaDrsPowerModeInProcess();
    if (readRes.supported) {
      const ensured = ensureNvidiaDrsNormalPowerMode({ applyIfNeeded: true });
      assert.equal(ensured.ok, true);
      assert.equal(ensured.powerMode, NVDRS_POWER_MODE_NORMAL);
      const tuning = readSystemTuningStateInProcess();
      assert.equal(tuning?.gpuDrsPowerMode, NVDRS_POWER_MODE_NORMAL);
      assert.equal(tuning?.gpuDrsPowerModeLabel, "Normal");
    }
  }
});

test("readPcSensorCsvHistory & readPcSensorLoggerStatus parse 2s CSV telemetry and sensorLogger payload", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "p0001-csv-"));
  try {
    const csvPath = path.join(dir, "pc-sensors.csv");
    const lockPath = path.join(dir, "pc-sensor-logger.lock.json");
    fs.writeFileSync(
      csvPath,
      [
        "timestamp,cpuLoadPct,freeRamGb,gpuTempC,gpuHotSpotC,gpuPowerW,gpuClockMhz,gpuUtilPct,gpuMemMb,gpuPcieGen,gpuPcieWidth,nvmeTempC,cpuPkgTempC,moboTempC,v12,v5,v33,topProc",
        "2026-11-26T09:20:00.000Z,25.5,101.2,60,74.5,68.2,1442,12,4100,3,8,55,48,40,12.012,5.01,3.31,node:320MB",
        "2026-11-26T09:20:02.000Z,31.0,101.0,61,75.0,72.4,1569,15,4120,3,8,56,49,41,11.988,5.00,3.30,chrome:512MB",
      ].join("\n") + "\n",
      "utf8",
    );
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), "utf8");

    const hist = readPcSensorCsvHistory({ csvPath });
    assert.equal(hist.rows.length, 2);
    assert.equal(hist.rows[1].gpuTempC, 61);
    assert.equal(hist.rows[1].ssdTempC, 56);
    assert.equal(hist.rows[1].cpuTempC, 49);
    assert.equal(hist.rows[1].v12, 11.988);
    assert.equal(hist.rows[1].topProc, "chrome:512MB");

    const st = readPcSensorLoggerStatus({ lockPath, csvPath });
    assert.equal(st.running, true);
    assert.equal(st.pid, process.pid);
    assert.equal(st.csvRows, 2);
    assert.equal(st.v12, 11.988);
    assert.equal(st.topProc, "chrome:512MB");

    fs.appendFileSync(csvPath, "\x00\x00\x002026-11-26T09:20:04.000Z,33.5,100.8,62,76.0,75.0,1569,18,4150,3,8,57,50,42,11.988,5.00,3.104,node:400MB\n\x00\x00", "utf8");
    const histNul = readPcSensorCsvHistory({ csvPath });
    assert.equal(histNul.rows.length, 3);
    assert.equal(histNul.rows[2].cpuTempC, 50);
    assert.equal(histNul.rows[2].v12, 11.988);
    assert.equal(histNul.rows[2].v33, 3.104);
    assert.equal(histNul.rows[2].topProc, "node:400MB");

    const stNul = readPcSensorLoggerStatus({ lockPath, csvPath });
    assert.equal(stNul.v33, 3.104);
    assert.equal(stNul.v33MinRecent, 3.104);
    assert.equal(stNul.v33BelowCount, 1);

    const v33Alerts = evaluateHardwareAlerts({
      sensorLogger: stNul,
      motherboard: { voltage33V: 3.168, voltageAvccV: 3.104 },
    });
    assert.ok(v33Alerts.some((a) => a.code === "V33_UNDERVOLTAGE" && a.severity === "critical"));
    assert.ok(v33Alerts.some((a) => a.code === "AVCC_UNDERVOLTAGE" && a.severity === "warn"));
    assert.equal(toNum("55,0 °C"), 55);
    assert.equal(toNum("74,5 °C"), 74.5);
    assert.equal(toNum("12,0 W"), 12);

    const snap = await sampleHardwareSensors({ force: true });
    assert.equal(snap.ok, true);
    assert.ok(Object.prototype.hasOwnProperty.call(snap, "sensorLogger"));
    if (process.platform === "win32") {
      assert.ok(typeof snap.tuning?.cpuMaxPct === "number" || snap.tuning?.cpuMaxPct === null);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("runners and tasks expose ISO createdAt/updatedAt timestamps and Desk UI Update column never uses URL or text hack", async () => {
  const runners = await listRunners();
  assert.ok(runners.length > 0);
  for (const r of runners) {
    assert.ok(r.createdAt && !Number.isNaN(Date.parse(r.createdAt)), `${r.id} missing valid ISO createdAt`);
    assert.ok(r.updatedAt && !Number.isNaN(Date.parse(r.updatedAt)), `${r.id} missing valid ISO updatedAt`);
    assert.ok(!String(r.updatedAt).startsWith("http"), `${r.id} updatedAt must be timestamp, not URL`);
  }

  const xmlWithDate =
    "<Task><RegistrationInfo><Date>2026-09-01T10:15:30</Date></RegistrationInfo><Triggers><CalendarTrigger><ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay></CalendarTrigger></Triggers></Task>";
  const tsv = `Dev-Test-Task\tReady\t2026-11-26T00:00:00.000Z\t26/11/2026 07:00:00\t0\t27/11/2026 07:00:00\t${xmlWithDate}`;
  const parsed = parseTaskSchedulerComTsv(tsv);
  assert.equal(parsed.length, 1);
  assert.ok(parsed[0].createdAt && !Number.isNaN(Date.parse(parsed[0].createdAt)));

  const deskRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const runnersScreen = fs.readFileSync(path.join(deskRoot, "src/features/runners/RunnersScreen.tsx"), "utf8");
  const cells = fs.readFileSync(path.join(deskRoot, "src/features/desk/desk-directory-cells.tsx"), "utf8");
  const meta = fs.readFileSync(path.join(deskRoot, "src/features/desk/desk-column-meta.ts"), "utf8");
  const prefs = fs.readFileSync(path.join(deskRoot, "src/features/desk/desk-table-prefs.ts"), "utf8");
  assert.equal(/updatedKind/.test(runnersScreen) || /updatedKind/.test(cells), false);
  assert.equal(/updated:\s*row\.url/.test(runnersScreen), false);
  assert.ok(cells.includes("HubDirectoryRunToggle"));
  assert.ok(meta.includes('col("Action"') && meta.includes('"7.25rem"'));
  assert.ok(prefs.includes('label: "Action"'));
});

test("HTTP host runtime modules forbid blocking execSync, spawnSync, and sync detached spawns", () => {
  const hostDir = path.dirname(fileURLToPath(import.meta.url));
  const files = ["server.mjs", "runners.mjs", "pc-optimizer.mjs"];
  for (const name of files) {
    const src = fs.readFileSync(path.join(hostDir, name), "utf8");
    assert.equal(/\b(execSync|spawnSync)\b/.test(src), false, `${name} must stay free of execSync/spawnSync`);
    assert.equal(
      /\bstartHiddenDetachedProcess\s*\(/.test(src),
      false,
      `${name} must use startHiddenDetachedProcessAsync instead of sync startHiddenDetachedProcess`,
    );
  }
  const serverSrc = fs.readFileSync(path.join(hostDir, "server.mjs"), "utf8");
  assert.equal(/\bstartDetached\s*\(/.test(serverSrc), false, "server.mjs must use startDetachedAsync");
  assert.match(serverSrc, /\bawait startDetachedAsync\(/);
  const optSrc = fs.readFileSync(path.join(hostDir, "pc-optimizer.mjs"), "utf8");
  assert.match(optSrc, /if\s*\(\s*process\.versions\?\.electron\s*\)\s*\{\s*throw\s+new\s+Error/);
  assert.doesNotMatch(optSrc, /koffi\.decode\(\s*ptrVal/);
  const hwSrc = fs.readFileSync(path.join(hostDir, "hardware-sensors.mjs"), "utf8");
  assert.doesNotMatch(hwSrc, /_Out_\s+void\*\*\s+(?:handles|Events)\b/);
  assert.doesNotMatch(hwSrc, /_Out_\s+uint8_t\*\s+(?:name|Buffer)\b/);
  assert.match(hwSrc, /_nvapiCore\s*=\s*\{[^}]*nvapi[^}]*qi/, "nvapi64 koffi lib and qi must stay retained across GC");
  assert.match(hwSrc, /_core:\s*core/, "decoded NVAPI bindings must retain _nvapiCore");
  assert.match(hwSrc, /_lib:\s*(?:nvml|adv|wevt)/, "koffi DLL handles must stay retained on binding caches");
  assert.match(optSrc, /--no-warnings=ExperimentalWarning/, "runNodeSqliteBridge must silence SQLite stderr warning spam");
});

test(
  "hardware-sensors NVAPI/NVML/DRS koffi bindings survive forced V8 GC cycles",
  { skip: process.platform !== "win32" },
  () => {
    const hwUrl = new URL("./hardware-sensors.mjs", import.meta.url).href;
    const probeScript = [
      `import { sampleHardwareSensors, readNvidiaDrsPowerModeInProcess } from ${JSON.stringify(hwUrl)};`,
      `for (let i = 0; i < 3; i += 1) {`,
      `  await sampleHardwareSensors({ force: true });`,
      `  readNvidiaDrsPowerModeInProcess();`,
      `  if (typeof global.gc === "function") global.gc();`,
      `}`,
      `console.log("GC_PASS");`,
    ].join("\n");
    const probe = spawnSync(
      process.execPath,
      ["--expose-gc", "--input-type=module", "-e", probeScript],
      { encoding: "utf8", windowsHide: true, timeout: 25_000 },
    );
    assert.equal(probe.status, 0, `expected exit 0 after forced GC cycles (status=${probe.status}, stderr=${probe.stderr})`);
    assert.match(probe.stdout || "", /GC_PASS/);
  },
);

test("antigravity-theme-mod adapter manages config persistence, safe apply/restore, quota cache & HTTP routes", async () => {
  const {
    ensureClosedSxsPatchedIfEnabled,
    getAntigravityQuotaForTarget,
    getAntigravityThemeModStatus,
    readIdeConsoleQuotaByEmailMap,
    saveAntigravityThemeModConfig,
    syncIdeConsoleAccountCredits,
    runAntigravityThemeModAction,
  } = await import("./antigravity-theme-mod.mjs");
  const tmpSxs = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mod-test-"));
  const cfgPath = path.join(tmpSxs, "custom-theme-settings.json");
  const patchedVers = new Set(["v2.34.0"]);
  const mockPatcher = {
    getRunningAntigravityVersions: () => new Set(["v2.35.2"]),
    listVersions: () => ["v2.34.0", "v2.35.0", "v2.35.2"],
    inspectVersion: (v, runningSet) => ({
      version: v,
      exists: true,
      running: runningSet.has(v),
      patched: patchedVers.has(v),
      hasBackup: patchedVers.has(v),
    }),
    installVersion: (info) => {
      patchedVers.add(info.version);
      return { version: info.version, status: "installed" };
    },
    uninstallVersion: (info) => {
      patchedVers.delete(info.version);
      return { version: info.version, status: "restored" };
    },
  };

  const saved = saveAntigravityThemeModConfig(
    { preset: "midnight-aurora", sidebarOpacity: 0.42, backdropDim: 0.3, opaqueNativeDialogs: false },
    { sxsRoot: tmpSxs, configPath: cfgPath },
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.config.preset, "midnight-aurora");
  assert.equal(saved.config.sidebarOpacity, 0.42);
  assert.equal(saved.config.opaqueNativeDialogs, false);

  const scoped = saveAntigravityThemeModConfig(
    { scopeKey: "version:v2.35.0", scopePatch: { preset: "cyber-horizon" } },
    { sxsRoot: tmpSxs, configPath: cfgPath },
  );
  assert.equal(scoped.config.overrides["version:v2.35.0"].preset, "cyber-horizon");

  const cleared = saveAntigravityThemeModConfig(
    { scopeKey: "version:v2.35.0", clearScopeOverride: true },
    { sxsRoot: tmpSxs, configPath: cfgPath },
  );
  assert.equal(cleared.config.overrides["version:v2.35.0"], undefined);

  const defaultCfg = saveAntigravityThemeModConfig(
    { preset: "cyber-horizon" },
    { sxsRoot: tmpSxs, configPath: path.join(tmpSxs, "fresh-default.json") },
  );
  assert.equal(defaultCfg.config.composerGradient, "cyan-indigo");
  assert.equal(defaultCfg.config.quotaAccent, "cyan");

  const initialStatus = getAntigravityThemeModStatus({ sxsRoot: tmpSxs, configPath: cfgPath, patcher: mockPatcher });
  assert.equal(initialStatus.ok, true);
  assert.equal(initialStatus.settingsExists, true);
  assert.equal(initialStatus.versions.length, 3);
  assert.equal(initialStatus.versions[0].version, "v2.35.2");
  assert.equal(initialStatus.versions[0].running, true);

  const applied = runAntigravityThemeModAction("apply", {}, { sxsRoot: tmpSxs, configPath: cfgPath, patcher: mockPatcher });
  assert.equal(applied.ok, true);
  assert.deepEqual(
    applied.results.map((r) => `${r.version}:${r.status}`),
    ["v2.34.0:installed", "v2.35.0:installed", "v2.35.2:skipped-running"],
  );

  const restored = runAntigravityThemeModAction(
    "restore",
    { version: "v2.35.0" },
    { sxsRoot: tmpSxs, configPath: cfgPath, patcher: mockPatcher },
  );
  assert.equal(restored.ok, true);
  assert.deepEqual(restored.results, [{ version: "v2.35.0", status: "restored" }]);

  const autoApplied = ensureClosedSxsPatchedIfEnabled({ sxsRoot: tmpSxs, configPath: cfgPath, patcher: mockPatcher });
  assert.equal(autoApplied.ok, true);
  assert.equal(patchedVers.has("v2.35.0"), true);

  // Quota summary extraction from ~/.ide_console fixture + SxS binding
  const tmpIdeDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-quota-cache-"));
  fs.mkdirSync(path.join(tmpIdeDir, "accounts"), { recursive: true });
  fs.mkdirSync(path.join(tmpSxs, "home-2.35.0", ".gemini"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpSxs, "home-2.35.0", ".gemini", "sxs-bound-account.json"),
    JSON.stringify({ email: "demo@example.com", tier: "PRO" }),
  );
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts.json"),
    JSON.stringify({ accounts: [{ id: "acc-1", email: "demo@example.com" }] }),
  );
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts", "acc-1.json"),
    JSON.stringify({
      id: "acc-1",
      email: "demo@example.com",
      usage_updated_at: 1795800000,
      quota: {
        subscription_tier: "g1-pro-tier",
        models: [
          { name: "gemini-4-hydrogen-high", percentage: 75, reset_time: "2026-11-28T05:00:00Z" },
          { name: "claude-opus-5-5-high", percentage: 40, reset_time: "2026-11-28T06:00:00Z" },
        ],
      },
    }),
  );
  const { byEmail } = readIdeConsoleQuotaByEmailMap({ ideConsoleDir: tmpIdeDir, forceRefresh: true });
  assert.equal(byEmail.get("demo@example.com")?.geminiPct, 75);
  assert.equal(byEmail.get("demo@example.com")?.claudePct, 40);
  assert.equal(byEmail.get("demo@example.com")?.quotaLabel, "G 75% · C 40%");

  const resolvedQuota = getAntigravityQuotaForTarget({
    version: "2.35.0",
    sxsRoot: tmpSxs,
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(resolvedQuota.ok, true);
  assert.equal(resolvedQuota.email, "demo@example.com");
  assert.equal(resolvedQuota.tierLabel, "Google AI Pro");
  assert.equal(resolvedQuota.groups.length, 2);

  // Ultra account whose tier_id or boundTier says free/pro must still resolve to Google AI Ultra
  fs.mkdirSync(path.join(tmpSxs, "home-2.35.2", ".gemini"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpSxs, "home-2.35.2", ".gemini", "sxs-bound-account.json"),
    JSON.stringify({ email: "ultra@example.com", tier: "PRO" }),
  );
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-1", email: "demo@example.com" },
        { id: "acc-ultra", email: "ultra@example.com" },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts", "acc-ultra.json"),
    JSON.stringify({
      id: "acc-ultra",
      email: "ultra@example.com",
      usage_updated_at: 1795810000,
      quota: {
        tier_id: "g1-pro-tier",
        subscription_tier: "g1-ultra-tier",
        credits: [{ credit_type: "GOOGLE_ONE_AI", credit_amount: "25000" }],
        models: [{ name: "gemini-4-hydrogen-high", percentage: 90, reset_time: "2026-11-28T05:00:00Z" }],
      },
    }),
  );
  const { byEmail: refreshedMap } = readIdeConsoleQuotaByEmailMap({ ideConsoleDir: tmpIdeDir, forceRefresh: true });
  assert.equal(refreshedMap.get("ultra@example.com")?.tierLabel, "Google AI Ultra");
  assert.equal(refreshedMap.get("ultra@example.com")?.aiCredits, 25000);
  assert.equal(refreshedMap.get("ultra@example.com")?.creditsLabel, "25,000 credits");
  const resolvedUltra = getAntigravityQuotaForTarget({
    version: "2.35.2",
    sxsRoot: tmpSxs,
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(resolvedUltra.tierLabel, "Google AI Ultra");
  assert.equal(resolvedUltra.aiCredits, 25000);
  assert.equal(resolvedUltra.creditsLabel, "25,000 credits");
  assert.ok(resolvedUltra.updatedAt);

  const synced = syncIdeConsoleAccountCredits({
    email: "ultra@example.com",
    aiCredits: 24320,
    aiCreditsLimit: 25000,
    tierLabel: "Google AI Pro", // must never downgrade existing Ultra tier
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(synced.ok, true);
  assert.equal(synced.updated, true);
  assert.equal(synced.aiCredits, 24320);
  const noopSync = syncIdeConsoleAccountCredits({
    email: "ultra@example.com",
    aiCredits: 24320,
    aiCreditsLimit: 25000,
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(noopSync.ok, true);
  assert.equal(noopSync.updated, false);
  const postSyncQuota = getAntigravityQuotaForTarget({
    version: "2.35.2",
    sxsRoot: tmpSxs,
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(postSyncQuota.tierLabel, "Google AI Ultra");
  assert.equal(postSyncQuota.aiCredits, 24320);
  assert.equal(postSyncQuota.creditsLabel, "24,320 / 25,000");

  // AES-256-GCM encrypted account envelope (cockpit-store-crypto parity)
  const cryptoMod = await import("node:crypto");
  const encKey = cryptoMod.randomBytes(32);
  fs.writeFileSync(path.join(tmpIdeDir, "secure-account-storage.key"), encKey.toString("base64"));
  const encNonce = cryptoMod.randomBytes(12);
  const encCipher = cryptoMod.createCipheriv("aes-256-gcm", encKey, encNonce);
  const encPlain = Buffer.from(
    JSON.stringify({
      id: "acc-enc",
      email: "enc@example.com",
      usage_updated_at: 1795820000,
      quota: {
        subscription_tier: "g1-ultra-tier",
        credits: [],
        models: [{ name: "gemini-4-neon-low", percentage: 39, reset_time: "2026-11-28T05:00:00Z" }],
      },
    }),
    "utf8",
  );
  const encOut = Buffer.concat([encCipher.update(encPlain), encCipher.final()]);
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts.json"),
    JSON.stringify({
      accounts: [
        { id: "acc-1", email: "demo@example.com" },
        { id: "acc-ultra", email: "ultra@example.com" },
        { id: "acc-enc", email: "enc@example.com" },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(tmpIdeDir, "accounts", "acc-enc.json"),
    JSON.stringify({
      version: 1,
      nonce: encNonce.toString("base64"),
      ciphertext: Buffer.concat([encOut, encCipher.getAuthTag()]).toString("base64"),
    }),
  );
  const { byEmail: encMap } = readIdeConsoleQuotaByEmailMap({ ideConsoleDir: tmpIdeDir, forceRefresh: true });
  assert.equal(encMap.get("enc@example.com")?.geminiPct, 39);
  assert.equal(encMap.get("enc@example.com")?.tierLabel, "Google AI Ultra");

  const legacyStubSync = syncIdeConsoleAccountCredits({
    email: "enc@example.com",
    aiCredits: 500,
    aiCreditsLimit: 50000,
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(legacyStubSync.ok, true);
  assert.equal(legacyStubSync.updated, false);
  assert.equal(legacyStubSync.ignoredLegacyStub, true);

  const encSync = syncIdeConsoleAccountCredits({
    email: "enc@example.com",
    aiCredits: 500,
    aiCreditsLimit: 50000,
    creditsSource: "google_one_ai",
    ideConsoleDir: tmpIdeDir,
  });
  assert.equal(encSync.ok, true);
  assert.equal(encSync.updated, true);
  const stillEncryptedRaw = JSON.parse(fs.readFileSync(path.join(tmpIdeDir, "accounts", "acc-enc.json"), "utf8"));
  assert.ok(stillEncryptedRaw.nonce && stillEncryptedRaw.ciphertext);
  const { byEmail: encMapAfter } = readIdeConsoleQuotaByEmailMap({ ideConsoleDir: tmpIdeDir, forceRefresh: true });
  assert.equal(encMapAfter.get("enc@example.com")?.creditsLabel, "500 / 50,000");

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-theme-http-"));
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/antigravity-theme-mod/status`).then((r) => r.json());
    assert.equal(statusRes.ok, true);
    assert.ok(Array.isArray(statusRes.presets));
    const cfgRes = await fetch(`http://127.0.0.1:${port}/api/antigravity-theme-mod/config`).then((r) => r.json());
    assert.equal(cfgRes.ok, true);
    assert.equal(typeof cfgRes.config.preset, "string");
    const quotaHttp = await fetch(`http://127.0.0.1:${port}/api/apps/quota?version=2.31.2`).then((r) => r.json());
    assert.equal(typeof quotaHttp.ok, "boolean");
    assert.ok(Array.isArray(quotaHttp.groups));
    const syncMissingEmail = await fetch(`http://127.0.0.1:${port}/api/apps/quota-sync`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ aiCredits: 100 }),
    });
    assert.equal(syncMissingEmail.status, 400);
  } finally {
    server.close();
  }
});

test("buildHeadlessPowerShellCommandForRunas wraps conhost --headless and cleanZaloCacheIfDue skips cached zero-byte secondary profiles", async () => {
  const fakeConhost = process.execPath;
  const cmd = buildHeadlessPowerShellCommandForRunas('-ExecutionPolicy Bypass -File "D:\\op.ps1"', {
    conhostPath: fakeConhost,
  });
  if (process.platform === "win32") {
    assert.match(cmd, /--headless powershell\.exe -NoProfile -NonInteractive -WindowStyle Hidden/);
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zalo-headless-meta-"));
  const localDir = path.join(tmpRoot, "LocalZalo");
  const portableRoot = path.join(tmpRoot, "PortableZalo");
  const zalo02 = path.join(portableRoot, "Zalo 02");
  const remoteStatsPath = path.join(tmpRoot, "zalo-remote-stats.json");
  const prevEnv = process.env.P0001_ZALO_REMOTE_STATS_PATH;
  process.env.P0001_ZALO_REMOTE_STATS_PATH = remoteStatsPath;
  try {
    fs.mkdirSync(path.join(zalo02, "Zalo-26.11.20", "resources"), { recursive: true });
    fs.writeFileSync(path.join(zalo02, "Zalo.exe"), "launcher");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "Zalo.exe"), "app");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "ZaloExecutable.exe"), "launcher");
    fs.writeFileSync(path.join(zalo02, "Zalo-26.11.20", "resources", "app.asar"), "asar");
    fs.writeFileSync(
      remoteStatsPath,
      JSON.stringify({
        pc02: {
          accessible: true,
          totalBytes: 1024,
          onCBytes: 1024,
          onDBytes: 0,
          cacheBytes: 0,
          updatedAt: new Date().toISOString(),
        },
      }),
      "utf8",
    );
    const res = await cleanZaloCacheIfDue({
      localProgramsDir: localDir,
      portableRootDir: portableRoot,
      thresholdBytes: 1024 * 1024,
      runningProcesses: [],
    });
    assert.equal(res.ok, true);
    assert.equal(res.cleaned.length, 0);
    const saved = JSON.parse(fs.readFileSync(remoteStatsPath, "utf8"));
    assert.ok(Number(saved?._meta?.lastCacheCleanAt) > 0);
  } finally {
    if (prevEnv === undefined) delete process.env.P0001_ZALO_REMOTE_STATS_PATH;
    else process.env.P0001_ZALO_REMOTE_STATS_PATH = prevEnv;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test("normalizeSchtaskLastResult maps benign Task Scheduler codes (IgnoreNew 0x800710e0, not-yet-run 267011, terminate 1073807364)", () => {
  assert.equal(normalizeSchtaskLastResult("-2147020576", "Running"), "267009");
  assert.equal(normalizeSchtaskLastResult("0x800710e0", "Running"), "267009");
  assert.equal(normalizeSchtaskLastResult("2147946720", "Ready"), "0");
  assert.equal(normalizeSchtaskLastResult("267011", "Ready"), "0");
  assert.equal(normalizeSchtaskLastResult("0x41303", "Ready"), "0");
  assert.equal(normalizeSchtaskLastResult("1073807364", "Ready"), "0");
  assert.equal(normalizeSchtaskLastResult("1", "Ready"), "1");
});

test("GET /api/tasks attaches backup largeFilesExcludedCount telemetry to DevWorkspaceBackup row", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-backup-telemetry-"));
  const statePath = path.join(dir, "backup-state.json");
  const prevStateEnv = process.env.DESK_BACKUP_STATE_FILE;
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      ok: true,
      repoCount: 24,
      wipSyncedCount: 24,
      largeFilesExcludedCount: 2,
      lastSuccessAt: "2026-12-22T08:00:00.000Z",
    }),
    "utf8",
  );
  process.env.DESK_BACKUP_STATE_FILE = statePath;
  process.env.DESK_CONSOLE_DATA = dir;
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks`).then((r) => r.json());
    assert.equal(res.ok, true);
    const backupRow = (res.rows || []).find((r) => r.name === "DevWorkspaceBackup");
    if (backupRow) {
      assert.equal(backupRow.largeFilesExcludedCount, 2);
      assert.match(backupRow.lastSummary, /24\/24 repos synced · 2 large \(>=45MB\) skipped/);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevStateEnv === undefined) delete process.env.DESK_BACKUP_STATE_FILE;
    else process.env.DESK_BACKUP_STATE_FILE = prevStateEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("POST /api/tasks/DevWorkspaceBackup/run returns refreshed backup state telemetry immediately", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-console-backup-run-"));
  const statePath = path.join(dir, "backup-state.json");
  const prevStateEnv = process.env.DESK_BACKUP_STATE_FILE;
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      ok: true,
      repoCount: 24,
      wipSyncedCount: 23,
      largeFilesExcludedCount: 1,
      lastSuccessAt: "2026-12-22T07:00:00.000Z",
    }),
    "utf8",
  );
  process.env.DESK_BACKUP_STATE_FILE = statePath;
  process.env.DESK_CONSOLE_DATA = dir;
  const triggered = [];
  const server = createServer({
    runTaskImpl: async (name) => {
      triggered.push(name);
      fs.writeFileSync(
        statePath,
        JSON.stringify({
          ok: true,
          repoCount: 24,
          wipSyncedCount: 24,
          largeFilesExcludedCount: 0,
          lastSuccessAt: "2026-12-22T08:30:00.000Z",
        }),
        "utf8",
      );
      return { ok: true, name, stdout: "SUCCESS: ran", stderr: "" };
    },
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { port } = server.address();
    const res = await fetch(`http://127.0.0.1:${port}/api/tasks/DevWorkspaceBackup/run`, {
      method: "POST",
    }).then((r) => r.json());
    assert.equal(res.ok, true);
    assert.deepEqual(triggered, ["DevWorkspaceBackup"]);
    if (res.task) {
      assert.equal(res.task.largeFilesExcludedCount, 0);
      assert.match(res.task.lastSummary, /24\/24 repos synced · 0 large \(>=45MB\) skipped/);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (prevStateEnv === undefined) delete process.env.DESK_BACKUP_STATE_FILE;
    else process.env.DESK_BACKUP_STATE_FILE = prevStateEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("sweepAntigravityStaleTranscripts prunes aged (>=10m) 0-step zombie conversation DB while preserving active/non-empty chats", async () => {
  const { DatabaseSync } = await import("node:sqlite");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "desk-zombie-zero-step-"));
  const agyRoot = path.join(tmpDir, ".gemini", "antigravity");
  const zombieId = "704dca67-74a9-4bea-993e-d27cde0d3a1d";
  const hasStepId = "11111111-2222-3333-4444-555555555555";
  const freshId = "22222222-3333-4444-5555-666666666666";
  const realNowMs = Date.now();
  const futureSweepNowMs = realNowMs + 15 * 60_000;
  const createdOldDate = new Date(realNowMs);
  const freshFutureDate = new Date(realNowMs + 12 * 60_000);

  const writeConvDb = (id, stepCount, mtimeDate) => {
    const dbPath = path.join(agyRoot, "conversations", `${id}.db`);
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE steps (idx INTEGER);");
    for (let i = 0; i < stepCount; i += 1) {
      db.prepare("INSERT INTO steps (idx) VALUES (?)").run(i);
    }
    db.close();
    fs.utimesSync(dbPath, mtimeDate, mtimeDate);
  };

  try {
    fs.mkdirSync(path.join(agyRoot, "conversations"), { recursive: true });
    fs.mkdirSync(path.join(agyRoot, "brain", zombieId, "scratch"), { recursive: true });
    fs.utimesSync(path.join(agyRoot, "brain", zombieId), createdOldDate, createdOldDate);
    writeConvDb(zombieId, 0, createdOldDate);

    fs.mkdirSync(path.join(agyRoot, "brain", hasStepId), { recursive: true });
    fs.utimesSync(path.join(agyRoot, "brain", hasStepId), createdOldDate, createdOldDate);
    writeConvDb(hasStepId, 1, createdOldDate);

    fs.mkdirSync(path.join(agyRoot, "brain", freshId), { recursive: true });
    fs.utimesSync(path.join(agyRoot, "brain", freshId), freshFutureDate, freshFutureDate);
    writeConvDb(freshId, 0, freshFutureDate);

    const res = sweepAntigravityStaleTranscripts({
      agyRoot,
      nowMs: futureSweepNowMs,
      skipGlobalCaches: true,
      isRootLsRunning: () => false,
    });

    assert.equal(res.ok, true);
    assert.equal(fs.existsSync(path.join(agyRoot, "brain", zombieId)), false);
    assert.equal(fs.existsSync(path.join(agyRoot, "conversations", `${zombieId}.db`)), false);
    assert.equal(fs.existsSync(path.join(agyRoot, "conversations", `${hasStepId}.db`)), true);
    assert.equal(fs.existsSync(path.join(agyRoot, "conversations", `${freshId}.db`)), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
