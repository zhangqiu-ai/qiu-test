// Imported only by the disposable manual fixture. The worker owns the profile
// lock, link checks and pre-migration backup for the lifetime of this launch.
import { lstatSync } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import path from "node:path";

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export async function manualProfileRoot(): Promise<string | undefined> {
  const requested = process.env.QIUTEST_PROFILE_ROOT;
  if (requested === undefined) return undefined;
  const python = process.env.QIUTEST_PYTHON;
  if (!python || !path.isAbsolute(python) || !path.isAbsolute(requested))
    throw new Error("Missing manual profile location");
  const parent = path.join(path.dirname(python), "manual");
  const parts = path.relative(parent, requested).split(path.sep);
  if (
    parts.length === 3 &&
    parts[0].startsWith("rehearsal-") &&
    uuid.test(parts[0].slice("rehearsal-".length))
  )
    parts.shift();
  if (
    parts.length !== 2 ||
    parts[0] !== "qiuge-helper" ||
    parts[1] !== "qiuge-electron-e2e-qiutest1"
  )
    throw new Error("Unexpected manual profile location");
  for (const directory of [requested, path.join(requested, "userData")]) {
    if (
      !(await lstat(directory)).isDirectory() ||
      path.relative(directory, await realpath(directory)) !== ""
    )
      throw new Error("Invalid manual profile directory");
  }
  return requested;
}

// A new template is used by the app when creating additional workspaces.
// Migrate existing databases directly, without copying a blank DB over them.
export async function migrateManualProfile(root: string, deploy: (database: string) => void) {
  const data = path.join(root, "userData");
  const databases = [path.join(root, "template.db"), path.join(data, "qiuge_helper.db")];
  const workspaces = path.join(data, "workspaces");
  const entries = await readdir(workspaces, { withFileTypes: true }).catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return [];
      throw error;
    },
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || !uuid.test(entry.name)) continue;
    const file = path.join(workspaces, entry.name, "qiuge_helper.db");
    // Never recreate missing managed workspaces, or migrate imported backups.
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile()) databases.push(file);
  }
  for (const file of databases) {
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size === 0 ||
        path.relative(file, await realpath(file)) !== "")
    )
      throw new Error("Invalid manual database");
    deploy(file);
  }
}
