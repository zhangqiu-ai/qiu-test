import { expect, test } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchNormalElectron } from "./fixtures/transition-electron";

test.use({ trace: "off", screenshot: "off", video: "off" });

function verifyWindow(pid: number) {
  const python = process.env.QIUTEST_PYTHON;
  const cwd = process.env.QIUTEST_NATIVE_DIR;
  if (!python || !cwd || !path.isAbsolute(python) || !path.isAbsolute(cwd))
    throw new Error("Missing isolated native runner");
  const result = spawnSync(
    python,
    [
      "-I",
      "check.py",
      "--electron-pid",
      String(pid),
      "--electron-exe",
      path.resolve("node_modules/electron/dist/electron.exe"),
    ],
    { cwd, windowsHide: true, timeout: 30_000, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  const line = result.stdout.trim();
  expect(line).toMatch(/^QIUTEST \{.*\}$/);
  const native = JSON.parse(line.slice("QIUTEST ".length));
  expect(native).toMatchObject({
    native: "FlaUI.UIA3",
    mode: "electron-readonly",
    passed: true,
    processId: pid,
    handleVerified: true,
    interactive: true,
    offscreen: false,
  });
  expect(result.status).toBe(0);
  return native;
}

test("leave the isolated Windows desktop open for manual use", async () => {
  test.setTimeout((8 * 60 + 8) * 60_000);
  const dir = process.env.QIUTEST_MANUAL_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Missing manual session");
  const desktop = await launchNormalElectron({ outputDir: dir });
  try {
    const runtime = await desktop.app.evaluate(({ app }) => ({
      userData: app.getPath("userData"),
      isPackaged: app.isPackaged,
      pid: process.pid,
      platform: process.platform,
    }));
    expect(runtime.isPackaged).toBe(false);
    expect(runtime.platform).toBe("win32");
    expect(path.relative(desktop.root, runtime.userData)).toBe("userData");
    const version = await desktop.page.evaluate(() =>
      (window as unknown as {
        ipcRenderer: { invoke(channel: string): Promise<string> };
      }).ipcRenderer.invoke("getAppVersion"),
    );
    expect(version).toBe(JSON.parse(await readFile("package.json", "utf8")).version);
    await desktop.page
      .getByRole("button", { name: "个人离线使用", exact: true })
      .click({ timeout: 45_000 });
    await expect(
      desktop.page.getByRole("button", { name: "公司连接", exact: true }),
    ).toBeVisible({ timeout: 45_000 });
    const { pid } = runtime;
    const { native, interactive, handleVerified } = verifyWindow(pid);

    // The normal Windows close button hides the window to the tray. Observe
    // that native event once, without polling, focusing or navigating the UI.
    let closed = false;
    let crashed = false;
    desktop.page.once("crash", () => { crashed = true; });
    desktop.page.once("close", () => { closed = true; });
    const windowHandle = await desktop.app.browserWindow(desktop.page);
    void windowHandle.evaluate(win => new Promise<void>(resolve => {
      win.once("close", () => resolve());
    })).then(() => { closed = true; }, () => { closed = true; });

    const ready = path.join(dir, "ready.json");
    await writeFile(ready + ".tmp", JSON.stringify({ pid, version, native, interactive, handleVerified }));
    await rename(ready + ".tmp", ready);
    while (!closed && !crashed && !existsSync(path.join(dir, "stop"))) await delay(500);
    if (crashed) throw new Error("Manual renderer crashed");
    if (closed) await writeFile(path.join(dir, "window-closed"), "");
  } finally {
    await desktop.close();
  }
});
