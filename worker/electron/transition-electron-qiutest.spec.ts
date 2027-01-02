import { expect, test, type Page } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  launchNormalElectron,
  type NormalElectronFixture,
} from "./fixtures/transition-electron";

async function checkNativeWindow(pid: number, evidencePath: string) {
  const cwd = process.env.QIUTEST_NATIVE_DIR;
  if (cwd === undefined) return null;
  const python = process.env.QIUTEST_PYTHON;
  if (!python || !path.isAbsolute(python) || !path.isAbsolute(cwd)) {
    throw new Error(
      "Expected absolute QIUTEST_PYTHON and QIUTEST_NATIVE_DIR paths",
    );
  }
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
  const native: unknown = JSON.parse(line.slice("QIUTEST ".length));
  await writeFile(evidencePath, JSON.stringify(native, null, 2));
  console.log(line);
  expect(result.status).toBe(0);
  expect(native).toMatchObject({
    native: "FlaUI.UIA3",
    mode: "electron-readonly",
    passed: true,
    handleVerified: true,
    processId: pid,
  });
  return native;
}

async function verifyIsolatedDesktop(desktop: NormalElectronFixture) {
  const runtime = await desktop.app.evaluate(({ app }) => ({
    userData: app.getPath("userData"),
    isPackaged: app.isPackaged,
    pid: process.pid,
    platform: process.platform,
    electron: process.versions.electron,
  }));
  expect(runtime.isPackaged).toBe(false);
  expect(runtime.platform).toBe("win32");
  const ipcVersion = await desktop.page.evaluate(() =>
    (window as unknown as {
      ipcRenderer: { invoke(channel: string): Promise<string> };
    }).ipcRenderer.invoke("getAppVersion"),
  );
  expect(ipcVersion).toBe(JSON.parse(await readFile("package.json", "utf8")).version);
  const profiles = await desktop.page.evaluate(() =>
    (window as unknown as {
      ipcRenderer: { invoke(channel: string): Promise<{ data: { id: string; allowed: boolean }[] }> };
    }).ipcRenderer.invoke("ai:codex:listPermissionProfiles"),
  );
  expect(profiles.data).toContainEqual(expect.objectContaining({ id: ":read-only", allowed: true }));
  expect(path.relative(desktop.root, runtime.userData)).toBe("userData");
  return {
    ipcVersion,
    runtimeProfiles: profiles.data.length,
    pid: runtime.pid,
    platform: runtime.platform,
    electron: runtime.electron,
  };
}

async function openMolds(page: Page) {
  await expect(
    page.getByRole("button", { name: "公司连接", exact: true }),
  ).toBeVisible({ timeout: 45_000 });
  const nav = page.getByRole("navigation", { name: "主导航", exact: true });
  await nav.getByRole("button", { name: "工作", exact: true }).click();
  await nav.getByRole("button", { name: "模具", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "新建模具", exact: true }),
  ).toBeVisible();
}

test("QiuTest personal offline mold survives an Electron restart", async ({}, info) => {
  const id = randomUUID().slice(0, 8);
  const mold = {
    name: `测试模具-${id}`,
    number: `QT-${id}`,
    customer: `测试客户-${id}`,
  };
  const desktop = await launchNormalElectron({
    outputDir: info.outputPath("native"),
  });
  const capture = (name: string) =>
    desktop.page.screenshot({ path: info.outputPath(name), timeout: 10_000 });
  const imageName = `模具樣圖 (${id}).png`;
  const verifyList = async () => {
    const preview = desktop.page.getByRole("button", {
      name: `预览${mold.name}图片`,
      exact: true,
    });
    await expect(preview).toBeVisible();
    await expect.poll(() =>
      preview.evaluate((button) => button.querySelector("img")?.naturalWidth ?? 0),
    ).toBeGreaterThan(0);
    for (const value of Object.values(mold)) {
      await expect(
        desktop.page.getByText(value, { exact: true }).first(),
      ).toBeVisible();
    }
  };
  try {
    const initial = await verifyIsolatedDesktop(desktop);
    const { page } = desktop;
    await page
      .getByRole("button", { name: "个人离线使用", exact: true })
      .click();
    await openMolds(page);
    await page.getByRole("button", { name: "新建模具", exact: true }).click();
    const form = page.getByTestId("mold-create-modal");
    await form.getByRole("textbox", { name: /^模具名称/ }).fill(mold.name);
    await form.getByRole("textbox", { name: /^模具编号/ }).fill(mold.number);

    // 新的隔離資料庫沒有客戶，透過表單內的客戶選擇器建立必要的關聯。
    await form.getByRole("button", { name: "客户", exact: true }).click();
    await page.getByRole("textbox", { name: "客户名称" }).fill(mold.customer);
    await page.getByRole("button", { name: "创建", exact: true }).click();
    await expect(
      form.getByRole("button", { name: mold.customer }),
    ).toBeVisible();
    const folder = path.join(desktop.root, "測試素材 + 中文");
    await mkdir(folder);
    const imagePath = path.join(folder, imageName);
    await copyFile("icon.png", imagePath);
    await form.getByLabel("图片上传区域，支持 Ctrl/⌘+V 粘贴图片", { exact: true })
      .drop({ files: imagePath });
    const image = form.getByRole("img", { name: imageName, exact: true });
    await expect(image).toBeVisible();
    await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    await capture("01-filled.png");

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
    await verifyList();
    await capture("02-saved.png");
    const nativeInitial = await checkNativeWindow(
      initial.pid,
      info.outputPath("native-initial.json"),
    );

    await desktop.relaunch();
    const restarted = await verifyIsolatedDesktop(desktop);
    expect(restarted.pid).not.toBe(initial.pid);
    await openMolds(desktop.page);
    await verifyList();
    await capture("03-restarted.png");
    const nativeRestarted = await checkNativeWindow(
      restarted.pid,
      info.outputPath("native-restarted.json"),
    );
    await writeFile(
      info.outputPath("mold-evidence.json"),
      JSON.stringify(
        {
          mold,
          initial,
          restarted,
          nativeInitial,
          nativeRestarted,
          saveStatus: response.status(),
          persisted: true,
          dragImport: imageName,
        },
        null,
        2,
      ),
    );
  } catch (error) {
    await capture("failure.png").catch(() => undefined);
    throw error;
  } finally {
    await desktop.close();
  }
});

// Only the restored source tree selects additional cases. No CLI paths, shell
// strings, local modules or shared profiles are copied into the job.
const caseDirectory = fileURLToPath(new URL("./qiutest", import.meta.url));
const directory = lstatSync(caseDirectory, { throwIfNoEntry: false });
if (directory) {
  if (!directory.isDirectory()) throw Error("Invalid QiuTest case directory");
  for (const file of readdirSync(caseDirectory).sort()) {
    const location = path.join(caseDirectory, file);
    const stat = lstatSync(location);
    if (
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}\.spec\.ts$/.test(file) ||
      !stat.isFile() ||
      stat.nlink !== 1
    )
      throw Error("Expected a single regular e2e/qiutest/<name>.spec.ts file");

    test("QiuTest additional case " + file, async ({}, info) => {
      const sha256 = createHash("sha256").update(await readFile(location)).digest("hex");
      const run = (await import(pathToFileURL(location).href)).default;
      if (typeof run !== "function")
        throw Error("Expected a default async function (desktop, testInfo)");
      const desktop = await launchNormalElectron({ outputDir: info.outputPath("desktop") });
      try {
        const execution = run(desktop, info);
        if (typeof execution?.then !== "function")
          throw Error("QiuTest case must return a promise");
        await execution;
      } finally {
        await desktop.close();
      }
      if (info.expectedStatus !== "passed" || info.errors.length)
        throw Error("QiuTest additional case did not pass");
      await writeFile(info.outputPath("qiutest-case.json"), JSON.stringify({ file, sha256 }));
    });
  }
}
