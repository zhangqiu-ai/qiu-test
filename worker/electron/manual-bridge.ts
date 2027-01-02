import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";

type Counts = Partial<Record<"customers" | "molds" | "products" | "styles" | "tasks", number>>;

async function publish(file: string, value: unknown) {
  await writeFile(file + ".tmp", JSON.stringify(value));
  await rename(file + ".tmp", file);
}

// One short-lived channel per Windows job. The Python supervisor signs only
// validated requests received from the controller over the existing mTLS lease.
export function manualBridge(
  dir: string,
  key: string,
  target: () => Promise<string | undefined>,
  seed: (target: string, counts: Counts) => Promise<{ created: Counts; existing: Counts }>,
  stopped: () => boolean,
) {
  const inbox = path.join(dir, "demo-request");
  const seen = new Set<string>();
  let next = 0;
  let busy = false;
  let result: object | undefined;

  async function tick() {
    if (result) {
      await publish(path.join(dir, "demo-result.json"), result);
      result = undefined;
    }
    if (Date.now() >= next) {
      next = Date.now() + 8000;
      const fingerprint = await target().catch(() => undefined);
      await publish(path.join(dir, "demo-target.json"), fingerprint ?? null);
    }
    if (!existsSync(inbox)) return;
    const message = await readFile(inbox, "utf8");
    await unlink(inbox);
    if (message.length > 1024 || message[64] !== "\n") return;
    const body = message.slice(65);
    const signature = createHmac("sha256", key).update(body).digest("hex");
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(message.slice(0, 64)))) return;
    const { id, target: expected, counts, expires } = JSON.parse(body);
    if (seen.has(id)) return;
    seen.add(id);
    result = { id, status: "failed" };
    if (expected === (await target()) && !stopped() && Date.now() < expires) {
      const { created, existing } = await seed(expected, counts);
      result = { id, status: "done", created, existing };
    }
  }

  // Keep the close/lease loop responsive even if the renderer is busy or gone.
  return async () => {
    if (busy || stopped()) return;
    busy = true;
    try {
      await tick();
    } catch {
      // Retry only reporting, never replay a write or log private application data.
    } finally {
      busy = false;
    }
  };
}
