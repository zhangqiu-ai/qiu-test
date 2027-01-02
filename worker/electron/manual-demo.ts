import type { Page } from "@playwright/test";

type Kind = "customers" | "molds" | "products" | "styles" | "tasks";
export type Counts = Partial<Record<Kind, number>>;
type Result = { created: Counts; existing: Counts };
type Command = { target: string; counts: Counts };
type Row = Record<string, unknown> & { id: string };

// Executed entirely inside the isolated renderer. Credentials and business
// records never cross the Playwright boundary, even when the API rejects a row.
async function runInDesktop(command: Command | null): Promise<string | Result> {
  if (location.origin !== "http://127.0.0.1:4179") throw Error("Unexpected renderer");
  const ipc = (
    window as unknown as {
      ipcRenderer: { invoke(name: string): Promise<Record<string, unknown>> };
    }
  ).ipcRenderer;

  async function session() {
    const active = await ipc.invoke("getActiveServerProfile");
    const backend = JSON.parse(localStorage.getItem("backend-server-storage") || "null")?.state;
    const profile = backend?.profiles?.find((p: Row) => p.id === backend.activeServerProfileId);
    const auth = JSON.parse(localStorage.getItem("auth-storage") || "null")?.state;
    const user = auth?.userInfo;
    if (
      !active?.id ||
      !active.managedRuntimeId ||
      active.kind !== "managed-local" ||
      active.mode !== "local" ||
      active.workspaceMode !== "personal" ||
      active.enabled !== true ||
      active.ownerAccountId ||
      active.cloudPersonalWorkspaceId ||
      active.runtimeState !== "running" ||
      !active.workspaceFingerprint ||
      active.host !== "127.0.0.1" ||
      typeof active.port !== "string" ||
      !/^[1-9]\d{0,4}$/.test(active.port) ||
      Number(active.port) > 65535 ||
      !profile ||
      [
        "id",
        "managedRuntimeId",
        "kind",
        "mode",
        "workspaceMode",
        "host",
        "port",
        "workspaceInstanceId",
        "workspaceFingerprint",
      ].some((key) => active[key] !== profile[key]) ||
      !auth?.isLoggedIn ||
      auth.cloudAccountId ||
      auth.cloudToken ||
      typeof auth.token !== "string" ||
      !auth.token ||
      !user?.id ||
      !user.workspace_id ||
      user.is_active !== true ||
      user.identity_source !== "offline" ||
      user.workspace_mode !== "personal" ||
      active.workspaceInstanceId !== user.workspace_id
    )
      throw Error("No local offline workspace");
    const key = JSON.stringify([
      active.id,
      active.managedRuntimeId,
      active.port,
      active.workspaceFingerprint,
      user.workspace_id,
      user.id,
      auth.privateIdentityGeneration,
    ]);
    return {
      key,
      port: active.port,
      fingerprint: active.workspaceFingerprint,
      token: auth.token,
      user,
    };
  }

  const initial = await session();
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(initial.key));
  const fingerprint = Array.from(new Uint8Array(digest), (n) => n.toString(16).padStart(2, "0")).join(
    "",
  );
  if (!command) return fingerprint;
  if (fingerprint !== command.target) throw Error("Manual target changed");

  const { counts } = command;
  const deadline = Date.now() + 60_000;
  const paths = {
    customers: "customers",
    molds: "molds",
    products: "products",
    styles: "product-styles",
    tasks: "job-tasks",
  };
  const keys = {
    customers: "customer_number",
    molds: "mold_number",
    products: "product_number",
    styles: "style_code",
    tasks: "title",
  };
  const kinds = Object.keys(paths) as Kind[];
  const needed = kinds.filter(
    (kind) => counts[kind] || (kind === "customers" && (counts.molds || counts.products)),
  );
  const code = (kind: Kind, index: number) =>
    "QTDEMO-" + kind[0].toUpperCase() + String(index + 1).padStart(2, "0");
  const marker = (number: string) => "QiuTest / " + number;
  async function request(path: string, body?: Record<string, unknown>) {
    const current = await session();
    if (current.key !== initial.key || current.token !== initial.token || Date.now() >= deadline)
      throw Error("Manual session changed or expired");
    const response = await fetch("http://127.0.0.1:" + initial.port + "/api/v1/" + path, {
      method: body ? "POST" : "GET",
      headers:
        path === "workspace/identity"
          ? {}
          : { Authorization: "Bearer " + current.token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      credentials: "omit",
      redirect: "error",
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw Error("Offline request failed");
    return response.json();
  }
  async function checkUser() {
    const me = await request("users/me");
    if (
      me.id !== initial.user.id ||
      me.workspace_id !== initial.user.workspace_id ||
      me.workspace_mode !== "personal" ||
      me.identity_source !== "offline" ||
      me.is_active !== true
    )
      throw Error("Unexpected workspace identity");
  }
  async function inspect(kind: Kind) {
    const prefix = code(kind, 0).slice(0, -2);
    const params = new URLSearchParams({ limit: "100", include_inactive: "true" });
    if (kind === "customers")
      params.set(
        "value_filters",
        JSON.stringify({ number: Array.from({ length: 20 }, (_, i) => code(kind, i)) }),
      );
    else params.set(keys[kind], prefix);
    const rows = new Map<string, Row>();
    // Query task notes as well as the title so an edited task cannot be silently duplicated.
    for (const query of kind === "tasks"
      ? [params.toString(), "limit=100&notes=" + prefix]
      : [params.toString()]) {
      const route = kind === "molds" ? "molds/index" : paths[kind];
      const list = await request(route + "?" + query);
      if (!Array.isArray(list.data) || list.count !== list.data.length || list.count > 100)
        throw Error("Incomplete lookup");
      // Molds expose only an ID index and a read-only batch endpoint.
      if (kind === "molds" && list.count) {
        if (list.count > 50) throw Error("Unexpected mold count");
        const ids = list.data.map((row: Row) => row.id);
        list.data = await request("molds/batch", { ids });
        if (
          !Array.isArray(list.data) ||
          list.data.length !== ids.length ||
          list.data.some((row: Row, i: number) => row.id !== ids[i])
        )
          throw Error("Incomplete mold readback");
      }
      for (const row of list.data as Row[]) {
        const value = String(row[keys[kind]]);
        const number = kind === "tasks" ? value.split(" ")[0] : value;
        if (
          !number.startsWith(prefix) ||
          typeof row.id !== "string" ||
          !row.id ||
          row[kind === "styles" ? "description" : "notes"] !== marker(number) ||
          row.is_active === false ||
          (rows.has(number) && rows.get(number)?.id !== row.id)
        )
          throw Error("Demo identifier conflict");
        rows.set(number, row);
      }
    }
    return rows;
  }

  // Verify the server on this port before sending any offline credentials.
  const identity = await request("workspace/identity");
  if (
    identity.workspaceInstanceId !== initial.user.workspace_id ||
    identity.fingerprint !== initial.fingerprint ||
    identity.mode !== "personal" ||
    identity.cloudWorkspaceId ||
    identity.ownerAccountId
  )
    throw Error("Offline service changed");
  await checkUser();
  const data = new Map<Kind, Map<string, Row>>();
  for (const kind of needed) data.set(kind, await inspect(kind));
  const created: Counts = {};
  const existing: Counts = {};
  const parts = ["外壳", "底座", "旋钮", "支架", "面板", "卡扣", "手柄", "盖板", "接头", "托盘"];
  function related(kind: Kind, i: number) {
    const size = counts[kind] || (kind === "customers" && (counts.molds || counts.products) ? 1 : 0);
    return size ? data.get(kind)?.get(code(kind, i % size)) : undefined;
  }

  function payload(kind: Kind, i: number): Record<string, unknown> {
    const number = code(kind, i);
    const notes = marker(number);
    const part = parts[i % parts.length];
    const name = "模拟" + part + " " + number.slice(-2);
    if (kind === "customers")
      return {
        customer_number: number,
        name: "模拟客户 " + number.slice(-2),
        notes,
        contact_name: "测试联系人 " + (i + 1),
      };
    // Keep the customer's identity consistent when e.g. 6 customers serve
    // 10 molds, 12 products and 20 tasks. Never follow edited links into real rows.
    const product = related("products", i);
    const productIndex = kind === "tasks" && counts.products ? i % counts.products : i;
    const mold = related("molds", productIndex);
    const moldIndex = counts.molds ? productIndex % counts.molds : productIndex;
    const customer = related("customers", moldIndex);
    if (kind === "styles")
      return {
        style_code: number,
        style_name: name + "系列",
        category: "注塑件",
        description: notes,
        items: product ? [{ product_id: product.id, quantity: 1, is_primary: true }] : [],
      };
    if (mold && kind !== "molds" && mold.customer_id !== customer?.id)
      throw Error("Demo mold customer changed");
    if (
      kind === "tasks" &&
      product &&
      (product.customer_id !== customer?.id || (mold && product.mold_id !== mold.id))
    )
      throw Error("Demo product links changed");
    if (kind === "tasks")
      return {
        title: number + " " + part + "尺寸复核",
        notes,
        priority: ["medium", "high", "low", "urgent"][i % 4],
        status: ["pending", "in_progress", "paused", "completed"][i % 4],
        task_type: product ? "product" : "other",
        product_update_status: "pending",
        product_id: product?.id,
        mold_id: mold?.id,
        customer_id: customer?.id,
        task_content: "核对" + part + "样件尺寸并记录检验结果",
      };
    if (!customer) throw Error("Missing demo customer");
    if (kind === "molds")
      return {
        mold_number: number,
        mold_name: name + "模具",
        mold_type: "new_mold",
        status: ["planning", "in_progress", "completed"][i % 3],
        customer_id: customer.id,
        notes,
      };
    return {
      product_number: number,
      product_name: name,
      product_type: "注塑件",
      customer_id: customer.id,
      mold_id: mold?.id,
      notes,
      status: ["planning", "in_development", "trial_production", "mass_production"][i % 4],
      product_color: ["白色", "灰色", "蓝色"][i % 3],
    };
  }
  for (const kind of needed) {
    const count = counts[kind];
    if (!count) continue;
    created[kind] = existing[kind] = 0;
    const rows = data.get(kind)!;
    const additions = new Map<string, Record<string, unknown>>();
    for (let i = 0; i < count; i++) {
      const number = code(kind, i);
      if (rows.has(number)) {
        existing[kind]++;
        continue;
      }
      const fields = payload(kind, i);
      const row = await request(paths[kind], fields);
      additions.set(number, fields);
      if (typeof row.id !== "string" || !row.id) throw Error("Missing created id");
      rows.set(number, row);
      created[kind]++;
    }
    const saved = await inspect(kind);
    for (let i = 0; i < count; i++) {
      const number = code(kind, i);
      const row = saved.get(number);
      if (!row || row.id !== rows.get(number)?.id) throw Error("Readback mismatch");
      const added = additions.get(number);
      if (!added) continue;
      for (const key of ["customer_id", "mold_id", "product_id"])
        if (added[key] && row[key] !== added[key]) throw Error("Missing relation");
      if (
        kind === "styles" &&
        counts.products &&
        (row.primary_product as Row | null)?.id !== related("products", i)?.id
      )
        throw Error("Missing style product");
    }
    data.set(kind, saved);
  }
  await checkUser();
  if ((await session()).key !== initial.key) throw Error("Workspace changed");
  return { created, existing };
}

export async function demoTarget(page: Page): Promise<string | undefined> {
  try {
    const result = await page.evaluate(runInDesktop, null);
    return typeof result === "string" && /^[a-f0-9]{64}$/.test(result) ? result : undefined;
  } catch {
    return undefined;
  }
}

const busy = new WeakSet<Page>();
export async function seedDemo(page: Page, target: string, counts: Counts): Promise<Result> {
  if (
    !/^[a-f0-9]{64}$/.test(target) ||
    !counts ||
    Array.isArray(counts) ||
    !Object.keys(counts).length ||
    Object.entries(counts).some(
      ([kind, n]) =>
        !["customers", "molds", "products", "styles", "tasks"].includes(kind) ||
        !Number.isInteger(n) ||
        n < 1 ||
        n > 20,
    )
  )
    throw Error("Invalid manual demo request");
  if (busy.has(page)) throw Error("Demo operation in progress");
  busy.add(page);
  try {
    const result = await page.evaluate(runInDesktop, { target, counts });
    if (!result || typeof result === "string") throw Error("Missing seed result");
    return result;
  } catch {
    // Never forward browser errors, which may contain response bodies or private data.
    throw Error(
      "Demo not verified. Check target, customer dependency and demo identifiers before retrying.",
    );
  } finally {
    busy.delete(page);
  }
}
