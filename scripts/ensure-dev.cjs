#!/usr/bin/env node

/**

 * Start Desk host + Vite :5180 if down. Does not kill healthy listeners.

 * Dev SSOT: isolated userData (desk-console-dev) + host :6011 — matches dev-node / Electron.

 */

const http = require("node:http");

const path = require("node:path");

const { startHiddenDetachedProcess, resolveNodeExe } = require("../../scripts/lib/win-shell-env.cjs");
const {
  computeFilesSignature,
  ensureDevWorkerWithFallback,
} = require("../../scripts/lib/dev-worker-freshness.cjs");
const { resolveDeskDevEnv } = require("./lib/desk-dev-env.cjs");



const root = path.resolve(__dirname, "..");

const force = process.argv.includes("--force");

const deskEnv = resolveDeskDevEnv();

const hostPort = Number(deskEnv.DESK_API_PORT || 6010);



function probe(url) {

  return new Promise((resolve) => {

    const req = http.get(url, { timeout: 800 }, (res) => {

      res.resume();

      resolve(res.statusCode != null && res.statusCode < 500);

    });

    req.on("error", () => resolve(false));

    req.on("timeout", () => {

      req.destroy();

      resolve(false);

    });

  });

}



function startNode(args, logFile, env) {

  startHiddenDetachedProcess({

    command: resolveNodeExe(),

    args,

    cwd: root,

    logFile,

    env,

  });

}



async function wait(url, ms = 45_000) {

  const deadline = Date.now() + ms;

  while (Date.now() < deadline) {

    if (await probe(url)) return true;

    await new Promise((r) => setTimeout(r, 400));

  }

  return false;

}



async function main() {
  const healthUrl = `http://127.0.0.1:${hostPort}/api/health`;
  const hostRes = await ensureDevWorkerWithFallback({
    toolName: "P0001",
    cwd: root,
    stateFile: path.join(root, ".dev-host-worker.state.json"),
    primaryPort: hostPort,
    fallbackStartPort: 6060,
    fallbackEndPort: 6079,
    expectedSignature: computeFilesSignature(root, ["host/server.mjs"]),
    force,
    waitMs: 45_000,
    spawnWorkerFn: (targetPort) =>
      startNode(
        [path.join(root, "host", "server.mjs")],
        path.join(root, ".dev-host.log"),
        { ...deskEnv, DESK_API_PORT: String(targetPort), FOLDER_SYNC_API_PORT: String(targetPort) },
      ),
  });
  const uiOk = !force && (await probe("http://127.0.0.1:5180/"));
  if (!uiOk) {
    startNode(
      [path.join(root, "node_modules", "vite", "bin", "vite.js"), "--host", "127.0.0.1", "--port", "5180"],
      path.join(root, ".dev-vite.log"),
      deskEnv,
    );
  }
  const host = Boolean(hostRes?.ok);
  const ui = await wait("http://127.0.0.1:5180/");
  console.log(
    JSON.stringify({
      ok: host && ui,
      host,
      ui,
      hostPort: hostRes?.apiPort || hostPort,
      fallback: Boolean(hostRes?.fallback),
      reason: hostRes?.reason || null,
      dataRoot: deskEnv.DESK_CONSOLE_DATA,
    }),
  );
  process.exit(host && ui ? 0 : 1);
}



main();

