import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "win32" && process.env.FORCE_VISIBLE_CONSOLE !== "1") {
  const require = createRequire(import.meta.url);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    String(process.env.HUB_PRELOAD_WINDOWS_HIDE || "").trim(),
    path.resolve(here, "..", "electron", "lib", "desktop-host-kit.cjs"),
    path.resolve(here, "..", "..", "scripts", "lib", "preload-windows-hide.cjs"),
    "E:\\Dev\\Tool\\scripts\\lib\\preload-windows-hide.cjs",
  ].filter(Boolean);

  for (const candidate of candidates) {
    try {
      if (!fs.existsSync(candidate)) continue;
      const loaded = require(candidate);
      if (loaded && typeof loaded.ensureDesktopWindowsHideGuard === "function") {
        loaded.ensureDesktopWindowsHideGuard();
      }
      const cp = require("node:child_process");
      if (cp.__windowsHideGuardV2Installed) break;
    } catch {
      /* try next candidate */
    }
  }
}
