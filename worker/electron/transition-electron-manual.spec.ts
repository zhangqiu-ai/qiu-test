import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { constants, existsSync } from "node:fs";
import {
  copyFile,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { launchNormalElectron } from "./fixtures/transition-electron";
import { manualBridge } from "./manual-bridge";
import { demoTarget, seedDemo } from "./manual-demo";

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

type Rehearsal = { stage: "seed" | "verify"; id: string };

function rehearsalProfile(): Rehearsal | undefined {
  const stage = process.env.QIUTEST_REHEARSAL;
  if (stage === undefined) return;
  const root = process.env.QIUTEST_PROFILE_ROOT;
  const python = process.env.QIUTEST_PYTHON;
  if (!root || !python || (stage !== "seed" && stage !== "verify"))
    throw new Error("Missing isolated rehearsal profile");
  const id = path
    .basename(path.dirname(path.dirname(root)))
    .slice("rehearsal-".length);
  if (
    !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) ||
    root !==
      path.join(
        path.dirname(python),
        "manual",
        "rehearsal-" + id,
        "qiuge-helper",
        "qiuge-electron-e2e-qiutest1",
      )
  )
    throw new Error("Refusing rehearsal outside its own profile");
  return { stage, id };
}

async function enterWorkspace(page: Page, rehearsal?: Rehearsal) {
  const login = page.getByRole("button", {
    name: /^(个人离线使用|個人離線使用|Use personal workspace offline)$/,
  });
  const navigation = page.getByRole("navigation", {
    name: /^(主导航|主導航|Main navigation)$/,
  });
  if (rehearsal?.stage !== "verify") {
    await expect(login.or(navigation).first()).toBeVisible({ timeout: 45_000 });
    if (await login.isVisible()) await login.click({ timeout: 45_000 });
  }
  // On the second rehearsal the application must restore its own offline session.
  await expect(navigation).toBeVisible({ timeout: 45_000 });
  if (!rehearsal) return;
  const { stage, id } = rehearsal;
  const flag = "qiutest.rehearsal";
  const saved = await page.evaluate((key) => localStorage.getItem(key), flag);
  expect(saved).toBe(stage === "verify" ? id : null);
  await expect(
    page.getByRole("button", { name: "公司连接", exact: true }),
  ).toBeVisible();
  await navigation.getByRole("button", { name: "工作", exact: true }).click();
  await navigation.getByRole("button", { name: "模具", exact: true }).click();
  const create = page.getByRole("button", { name: "新建模具", exact: true });
  await expect(create).toBeVisible();
  const short = id.slice(0, 8);
  const mold = {
    name: `测试模具-${short}`,
    number: `QT-${short}`,
    customer: `测试客户-${short}`,
  };
  const imageName = `模具樣圖 (${short}).png`;
  const source = path.join(process.env.QIUTEST_PROFILE_ROOT!, imageName);
  if (stage === "seed") {
    await create.click();
    const form = page.getByTestId("mold-create-modal");
    await form.getByRole("textbox", { name: /^模具名称/ }).fill(mold.name);
    await form.getByRole("textbox", { name: /^模具编号/ }).fill(mold.number);
    await form.getByRole("button", { name: "客户", exact: true }).click();
    await page.getByRole("textbox", { name: "客户名称" }).fill(mold.customer);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await expect(
      form.getByRole("button", { name: mold.customer }),
    ).toBeVisible();
    await copyFile("icon.png", source, constants.COPYFILE_EXCL);
    await form
      .getByLabel("图片上传区域，支持 Ctrl/⌘+V 粘贴图片", { exact: true })
      .drop({ files: source });
    const image = form.getByRole("img", { name: imageName, exact: true });
    await expect(image).toBeVisible();
    await expect
      .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
      .toBeGreaterThan(0);
    const [response] = await Promise.all([
      page.waitForResponse(
        (res) =>
          res.request().method() === "POST" &&
          new URL(res.url()).pathname.replace(/\/$/, "") === "/api/v1/molds",
      ),
      form.getByRole("button", { name: "新建", exact: true }).click(),
    ]);
    expect(["127.0.0.1", "localhost", "[::1]"]).toContain(
      new URL(response.url()).hostname,
    );
    expect([200, 201]).toContain(response.status());
    await expect(form).toHaveCount(0);
    await unlink(source);
    await page.evaluate(
      ([key, value]) => localStorage.setItem(key, value),
      [flag, id],
    );
  }
  expect(existsSync(source)).toBe(false);
  const preview = page.getByRole("button", {
    name: `预览${mold.name}图片`,
    exact: true,
  });
  await expect(preview).toBeVisible();
  await expect
    .poll(() =>
      preview.evaluate(
        (button) => button.querySelector("img")?.naturalWidth ?? 0,
      ),
    )
    .toBeGreaterThan(0);
  for (const value of Object.values(mold)) {
    await expect(page.getByText(value, { exact: true }).first()).toBeVisible();
  }
}

test("leave the isolated Windows desktop open for manual use", async () => {
  test.setTimeout((8 * 60 + 8) * 60_000);
  const dir = process.env.QIUTEST_MANUAL_DIR;
  if (!dir || !path.isAbsolute(dir)) throw new Error("Missing manual session");
  const rehearsal = rehearsalProfile();
  const demoKey = process.env.QIUTEST_DEMO_KEY;
  delete process.env.QIUTEST_DEMO_KEY;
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
      (
        window as unknown as {
          ipcRenderer: { invoke(channel: string): Promise<string> };
        }
      ).ipcRenderer.invoke("getAppVersion"),
    );
    expect(version).toBe(
      JSON.parse(await readFile("package.json", "utf8")).version,
    );
    if (process.env.QIUTEST_PROFILE_ROOT)
      expect(
        path.relative(desktop.root, process.env.QIUTEST_PROFILE_ROOT),
      ).toBe("");
    await enterWorkspace(desktop.page, rehearsal);
    const { pid } = runtime;
    const { native, interactive, handleVerified } = verifyWindow(pid);

    // The normal Windows close button hides the window to the tray. Observe
    // that native event once, without polling, focusing or navigating the UI.
    let closed = false;
    let crashed = false;
    desktop.page.once("crash", () => {
      crashed = true;
    });
    desktop.page.once("close", () => {
      closed = true;
    });
    const windowHandle = await desktop.app.browserWindow(desktop.page);
    void windowHandle
      .evaluate(
        (win) =>
          new Promise<void>((resolve) => {
            win.once("close", () => resolve());
          }),
      )
      .then(
        () => {
          closed = true;
        },
        () => {
          closed = true;
        },
      );

    const stopped = () => closed || crashed || existsSync(path.join(dir, "stop"));
    const poll = demoKey && !rehearsal && process.env.QIUTEST_PROFILE_ROOT
      ? manualBridge(
          dir,
          demoKey,
          () => demoTarget(desktop.page),
          (target, counts) => seedDemo(desktop.page, target, counts),
          stopped,
        )
      : undefined;
    const ready = path.join(dir, "ready.json");
    await writeFile(
      ready + ".tmp",
      JSON.stringify({ pid, version, native, interactive, handleVerified }),
    );
    await rename(ready + ".tmp", ready);
    let notified = false;
    while (!stopped()) {
      void poll?.();
      if (!notified && existsSync(path.join(dir, "update-available"))) {
        notified = true;
        void desktop.app
          .evaluate(({ Notification }) => {
            if (Notification.isSupported()) {
              new Notification({
                title: "QiuTest · 秋哥助手",
                body: "开发版有更新。当前测试不受影响，下次启动时自动更新。",
                silent: true,
              }).show();
            }
          })
          .catch(() => undefined);
      }
      await delay(500);
    }
    if (crashed) throw new Error("Manual renderer crashed");
    if (closed) await writeFile(path.join(dir, "window-closed"), "");
  } finally {
    await desktop.close();
  }
});
