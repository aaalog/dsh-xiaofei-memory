// src/client/index.tsx — dsh-xiaofei-memory management console (Browser half).
// A single overview page mounted to the `settings.section` slot.
// Config is read/written through the settings scope; data operations go
// through the host `memory-console` service bridged by the `remote` proxy.

import * as React from "react";
import cssText from "./styles.css";

type Role = { id: string; name: string; description: string; enabled: boolean };
type MemRow = { id: string; roleId: string; layer: string; content: string; strength: number; createdAt: string; score: number };
type Stats = { total: number; byLayer: Record<string, number>; byRole: Record<string, number> };

const NS = "dsh-xiaofei-memory";

/** Injected by build.mjs; the fallback covers source-mode runs. */
const BUILD_STAMP = typeof __DSHXF_BUILD__ === "string" ? __DSHXF_BUILD__ : "dev";

/**
 * Warn when the page and the running host come from different builds.
 *
 * Rebuilding writes new files to disk, but the host module is already in the
 * Node module cache — only a restart reloads it. Without this check the only
 * symptom is an "unknown op" error from whichever new op the page calls first.
 */
function useBuildMismatch(): { client: string; host: string | null } {
  const [host, setHost] = React.useState<string | null>(null);
  React.useEffect(() => {
    let alive = true;
    callBridge("build")
      .then((r) => { if (alive && r && typeof r.build === "string") setHost(r.build); })
      .catch(() => { if (alive) setHost("unknown"); });
    return () => { alive = false; };
  }, []);
  return { client: BUILD_STAMP, host };
}

function hostService(ctx: any, name: string): any {
  try {
    const remote = ctx?.remote;
    if (remote && typeof remote === "object") {
      const svc = (remote as any)[name];
      if (svc) return svc;
    }
  } catch { /* ignore */ }
  try {
    if (typeof ctx.get === "function") {
      const direct = ctx.get(name);
      if (direct) return direct;
    }
  } catch { /* ignore */ }
  return undefined;
}

/**
 * Data bridge to the host half. DSH only exposes build-time generated Remote
 * namespaces to the page, so this plugin's console operations travel over the
 * host's owner-only loopback route (`/dshxf/bridge`). The page is authenticated
 * by the DSH session cookie that the shell attaches to every Host request; the
 * injected DSHXF_BRIDGE token is sent as an extra header when the host
 * provided one (fallback for compositions without a connection service).
 */
async function callBridge(op: string, args: any = {}): Promise<any> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  const bridge = (globalThis as any).DSHXF_BRIDGE;
  if (bridge && typeof bridge.token === "string") headers["x-dshxf-token"] = bridge.token;
  // Absolute, not relative: the View also renders on /s/<id>, where a relative
  // "dshxf/bridge" would resolve to /s/dshxf/bridge and 404. The host mounts the
  // route at the root, so anchor it there.
  const res = await fetch("/dshxf/bridge", {
    method: "POST",
    headers,
    body: JSON.stringify({ op, args }),
  });
  let data: any = null;
  try { data = await res.json(); } catch { /* non-JSON body */ }
  if (!res.ok || !data || data.ok !== true) {
    throw new Error(
      res.status === 401 || res.status === 403
        ? "未授权：数据桥拒绝访问（请刷新页面）"
        : (data?.error ?? `HTTP ${res.status}`),
    );
  }
  return data.result;
}

// ── Shared list primitives ─────────────────────────────────────────────────
/**
 * How many rows fit on screen, capped at 12.
 *
 * A fixed page size either wastes a tall window or forces scrolling in a short
 * one, so the count follows the available height. The cap is 12 because more
 * than that stops being scannable regardless of screen size.
 */
const PAGE_SIZE_MAX = 12;
const PAGE_SIZE_MIN = 4;

function useRowsPerPage(rowHeight: number, cap = PAGE_SIZE_MAX): number {
  const [size, setSize] = React.useState(PAGE_SIZE_MIN);
  React.useEffect(() => {
    const compute = () => {
      // Reserve room for the tab chrome above the list and the pager below it.
      const available = Math.max(240, (window.innerHeight || 800) - 430);
      setSize(Math.min(cap, Math.max(PAGE_SIZE_MIN, Math.floor(available / rowHeight))));
    };
    compute();
    window.addEventListener("resize", compute);
    return () => window.removeEventListener("resize", compute);
  }, [rowHeight, cap]);
  return size;
}

/** Page slice + the page state the pager needs. */
function usePaged<T>(items: T[], size: number) {
  const [page, setPage] = React.useState(1);
  const pages = Math.max(1, Math.ceil(items.length / size));
  const current = Math.min(page, pages);
  // A new result set starts at page 1; staying on page 7 of a 2-page list was
  // showing an empty table.
  React.useEffect(() => { setPage(1); }, [items.length, size]);
  const start = (current - 1) * size;
  return { page: current, setPage, pages, slice: items.slice(start, start + size), start };
}

/** Numbered pager: previous / page numbers / next, plus a total. */
function Pager({ page, pages, total, onPage }: { page: number; pages: number; total: number; onPage: (p: number) => void }) {
  if (pages <= 1) {
    return <div className="dshxf-pager"><span className="dshxf-pager-info">{total} 条</span></div>;
  }
  const from = Math.max(1, Math.min(page - 2, pages - 4));
  const to = Math.min(pages, from + 4);
  const nums: number[] = [];
  for (let n = from; n <= to; n++) nums.push(n);
  return (
    <div className="dshxf-pager">
      <button className="dshxf-pg" disabled={page <= 1} onClick={() => onPage(page - 1)}>上一页</button>
      {nums.map((n) => (
        <button
          key={n}
          className={"dshxf-pg" + (n === page ? " dshxf-pg-on" : "")}
          aria-current={n === page ? "page" : undefined}
          onClick={() => onPage(n)}
        >{n}</button>
      ))}
      <button className="dshxf-pg" disabled={page >= pages} onClick={() => onPage(page + 1)}>下一页</button>
      <span className="dshxf-pager-info">{total} 条 · {pages} 页</span>
    </div>
  );
}

/**
 * Host context for this module instance.
 *
 * It used to be published as `window.__ctx__`, which handed every other
 * same-origin plugin the whole host context. Only this module needs it, so it
 * lives in module scope instead — same capability, no page-global surface.
 */
let hostCtx: any = undefined;

export function apply(ctx: any): () => void {
  hostCtx = ctx;
  try { injectCss(); } catch { /* ignore */ }
  probe("apply");

  // Primary mount: a first-class Conversation View tab, beside 对话/轨迹/上下文.
  // `conversation.view` is an open list with replaceRisk "none": registering a
  // fresh id adds a cell instead of shadowing a shipped one.
  const disposeView = mountConversationView(ctx);

  // Secondary mount: the detailed console in Settings, kept for the write-side
  // operations (role editing, manual sleep) that do not belong in a read-only
  // conversation tab.
  const disposeSettings = mountSettings(ctx);

  return () => {
    try { disposeView?.(); } catch { /* ignore */ }
    try { disposeSettings?.(); } catch { /* ignore */ }
  };
}

/**
 * Mount the memory view as a Conversation View tab.
 *
 * Ordered after the shipped 对话(0)/轨迹(10) and dsh-context's 上下文(20)/
 * 编队(30), so it lands at the right edge of the row without disturbing them.
 */
function mountConversationView(ctx: any): () => void {
  let disposeEntry: (() => void) | null = null;
  let disposeInjection: (() => void) | null = null;
  const register = () => {
    try { disposeEntry?.(); } catch { /* ignore */ }
    try {
      disposeEntry = ctx.slots.register(
        {
          name: "conversation.view",
          id: NS,
          order: 40,
          // A thunk so the label follows the active locale without re-registering.
          label: () => "记忆引擎",
        },
        MemoryView
      );
      probe("conversation.view registered");
    } catch (e) {
      console.warn("[dsh-xiaofei-memory] conversation.view unavailable:", e);
    }
  };
  try { disposeInjection = ctx.slots.inject("conversation.view", register); }
  catch (e) { console.warn("[dsh-xiaofei-memory] conversation.view inject failed", e); }
  return () => {
    try { disposeInjection?.(); } catch { /* ignore */ }
    try { disposeEntry?.(); } catch { /* ignore */ }
  };
}

/**
 * Mount the console into the Settings page section, following meow-memory's
 * strategy: use settingsScope.bind({namespace}) when present, otherwise poll
 * the configForms service (up to ~30s) and mount with configForms.get(ns).
 */
function mountSettings(ctx: any): () => void {
  const mountWithScope = (scope: any) => {
    probe("mountWithScope scope=" + (scope ? "yes" : "no"));
    let disposeEntry: (() => void) | null = null;
    let disposeInjection: (() => void) | null = null;
    const registerSection = () => {
      try { disposeEntry?.(); } catch { /* ignore */ }
      probe("register settings.section");
      try {
        disposeEntry = ctx.slots.register(
          {
            name: "settings.section",
            id: NS,
            order: 35,
            label: () => "小肥鱼记忆引擎",
            inject: () => ({ scope }),
          },
          ConsolePage
        );
      } catch (e) {
        console.warn("[dsh-xiaofei-memory] settings.section unavailable:", e);
      }
    };
    try { disposeInjection = ctx.slots.inject("settings.section", registerSection); }
    catch (e) { console.warn("[dsh-xiaofei-memory] settings slot inject failed", e); }
    return () => {
      try { disposeInjection?.(); } catch { /* ignore */ }
      try { disposeEntry?.(); } catch { /* ignore */ }
    };
  };

  const settingsScope = softService(ctx, "settingsScope");
  if (settingsScope !== undefined && settingsScope !== null) {
    probe("settingsScope present");
    return mountWithScope(typeof settingsScope.bind === "function" ? settingsScope.bind({ namespace: NS }) : settingsScope);
  }

  let disposer: (() => void) | null = null;
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    const forms = softService(ctx, "configForms");
    if (forms !== undefined && typeof forms.get === "function") {
      probe("configForms ready at attempt " + attempts);
      clearInterval(timer);
      disposer = mountWithScope(forms.get(NS));
    } else if (attempts >= 75) {
      clearInterval(timer);
      probe("configForms NOT ready after 30s");
      console.info("[dsh-xiaofei-memory] configForms not ready; settings section unregistered");
    }
  }, 400);
  return () => {
    clearInterval(timer);
    try { disposer?.(); } catch { /* ignore */ }
  };
}

function softService(ctx: any, name: string): any {
  try { if (typeof ctx.get === "function") return ctx.get(name); } catch { /* ignore */ }
  try { return ctx[name]; } catch { return undefined; }
}

/**
 * Diagnostic hook, now inert.
 *
 * It used to append a line to `%TEMP%\dshxf-probe.log` on every apply and on
 * every mount attempt, which is debugging scaffolding that should not ship. The
 * call sites are kept so the surrounding flow stays readable; the body is a
 * no-op, and it no longer needs the host context.
 */
function probe(_msg: string): void {
  /* intentionally empty */
}

/**
 * The 记忆引擎 Conversation View.
 *
 * Read-only by design: a conversation tab is for understanding, and every
 * mutation lives in the Settings console. The always-on block is rendered by
 * the host from the same selector the prompt section uses, so what is shown
 * here is exactly what the model receives.
 */
function MemoryView(_props: any) {
  const [core, setCore] = React.useState<any>(null);
  const [stats, setStats] = React.useState<Stats | null>(null);
  const [err, setErr] = React.useState("");
  const [q, setQ] = React.useState("");
  const [hits, setHits] = React.useState<MemRow[] | null>(null);
  const [busy, setBusy] = React.useState(false);
  const pageSize = useRowsPerPage(88);
  const pagedHits = usePaged(hits ?? [], pageSize);

  React.useEffect(() => {
    let alive = true;
    // Load independently: one failing op must not blank the whole view. The
    // always-on block is the primary content, so a stats failure should only
    // cost the numbers, not the page.
    callBridge("core")
      .then((c) => { if (alive) setCore(c); })
      .catch((e: any) => { if (alive) setErr(String(e?.message ?? e)); });
    callBridge("stats")
      .then((s) => { if (alive) setStats(s); })
      .catch(() => { /* stats are optional */ });
    return () => { alive = false; };
  }, []);

  const search = async () => {
    if (!q.trim()) { setHits(null); return; }
    setBusy(true);
    try { setHits(await callBridge("search", { query: q })); }
    catch (e: any) { setErr(String(e?.message ?? e)); }
    finally { setBusy(false); }
  };

  const layers = stats?.byLayer ?? {};
  const build = useBuildMismatch();
  const stale = build.host !== null && build.host !== "unknown" && build.host !== build.client;
  return React.createElement("div", {
    className: "dshxf-view",
    // Elect a composer overlay: the shell then gives the View the whole column
    // as a clipped, full-bleed area and turns the composer seat into an
    // absolutely positioned layer at the bottom. Own scrolling is this View's
    // job (`.dshxf-view` is its own scroller), and the opaque background above
    // the seat means no input box shows through — the same arrangement the
    // shipped trajectory and stats views use.
    "data-conversation-composer-overlay": "",
  },
    React.createElement("div", { className: "dshxf-inner" },
    stale
      ? React.createElement("div", { className: "dshxf-card dshxf-warn" },
          React.createElement("b", null, "插件已更新，但运行时仍在用旧版本"),
          React.createElement("div", { className: "dshxf-note" },
            `页面构建 ${build.client} · 运行时构建 ${build.host}。请重启 DSH 以加载新的后端模块。`))
      : null,
    err
      ? React.createElement("div", { className: "dshxf-card dshxf-danger" },
          React.createElement("div", { className: "dshxf-note" }, `数据桥错误：${err}`))
      : null,
    // ── always-on block ──────────────────────────────────────────────
    React.createElement("div", { className: "dshxf-card" },
      React.createElement("div", { className: "dshxf-card-head" },
        React.createElement("h3", { className: "dshxf-h" }, "常驻记忆"),
        React.createElement("span", { className: "dshxf-tag" },
          core ? `${core.entries?.length ?? 0} 条 · ${core.tokens} tokens` : "加载中…")
      ),
      React.createElement("p", { className: "dshxf-note" },
        "以下内容每轮都会作为系统提示词注入，不依赖检索。段名 ",
        React.createElement("code", null, core?.section ?? "memory:core"),
        "，顺序 ",
        React.createElement("code", null, String(core?.order ?? 10150)),
        "。"
      ),
      React.createElement("pre", { className: "dshxf-pre" }, core?.text || "（暂无常驻记忆）")
    ),

    // ── stats ────────────────────────────────────────────────────────
    React.createElement("div", { className: "dshxf-card" },
      React.createElement("h3", { className: "dshxf-h" }, "记忆总量"),
      React.createElement("div", { className: "dshxf-stats" },
        React.createElement("div", { className: "dshxf-stat" },
          React.createElement("b", null, String(stats?.total ?? 0)),
          React.createElement("span", null, "条活跃")),
        ["core", "weekly", "recent"].map((k) =>
          React.createElement("div", { className: "dshxf-stat", key: k },
            React.createElement("b", null, String(layers[k] ?? 0)),
            React.createElement("span", null, k)))
      )
    ),

    // ── search ───────────────────────────────────────────────────────
    React.createElement("div", { className: "dshxf-card" },
      React.createElement("h3", { className: "dshxf-h" }, "检索预览"),
      React.createElement("div", { className: "dshxf-row" },
        React.createElement("input", {
          className: "dshxf-in dshxf-grow",
          placeholder: "输入一句话，看会检索到什么…",
          value: q,
          onChange: (e: any) => setQ(e.target.value),
          onKeyDown: (e: any) => { if (e.key === "Enter") void search(); },
        }),
        React.createElement("button", {
          className: "dshxf-btn dshxf-primary",
          onClick: () => void search(),
          disabled: busy,
        }, busy ? "检索中…" : "检索")
      ),
      hits === null
        ? null
        : React.createElement(React.Fragment, null,
            React.createElement("div", { className: "dshxf-rows" },
              hits.length === 0
                ? React.createElement("div", { className: "dshxf-empty" }, "无匹配")
                : pagedHits.slice.map((m) =>
                    React.createElement("div", { className: "dshxf-rrow", key: m.id },
                      React.createElement("div", { className: "dshxf-rrow-top" },
                        React.createElement("span", { className: "dshxf-tag" }, m.layer),
                        React.createElement("span", { className: "dshxf-tag" }, m.roleId),
                        React.createElement("span", { className: "dshxf-tag dshxf-str" }, `强度 ${Number(m.strength).toFixed(2)}`),
                        React.createElement("span", { className: "dshxf-tag" }, `分 ${Number(m.score).toFixed(3)}`)
                      ),
                      React.createElement("div", { className: "dshxf-rrow-body" }, m.content)
                    ))),
            hits.length === 0
              ? null
              : React.createElement(Pager, {
                  page: pagedHits.page, pages: pagedHits.pages, total: hits.length, onPage: pagedHits.setPage,
                })
          )
    )
    )
  );
}

function injectCss() {
  try {
    // Always overwrite. The old version returned early when a tag already
    // existed, which is correct only across a full page load: when the module
    // is re-evaluated in place the previous tag survives, so the new stylesheet
    // was never applied and an update looked like it changed nothing.
    const existing = document.querySelector("style[data-dshxf-console-css]");
    const tag = existing ?? document.createElement("style");
    tag.dataset.dshxfConsoleCss = "true";
    tag.dataset.plugin = "dsh-xiaofei-memory";
    tag.textContent = cssText;
    if (!existing) document.head.appendChild(tag);
  } catch { /* ignore */ }
}

export const inject = ["slots"];

function ConsolePage(_props: any) {
  const [core, setCore] = React.useState<any>(null);
  const [stats, setStats] = React.useState<Stats | null>(null);
  const [err, setErr] = React.useState("");
  React.useEffect(() => {
    let alive = true;
    callBridge("core")
      .then((c) => { if (alive) setCore(c); })
      .catch((e: any) => { if (alive) setErr(String(e?.message ?? e)); });
    callBridge("stats")
      .then((s) => { if (alive) setStats(s); })
      .catch(() => { /* stats are optional */ });
    return () => { alive = false; };
  }, []);
  const layers = stats?.byLayer ?? {};
  return (
    <div className="dshxf-console">
      {err
        ? <div className="dshxf-card dshxf-danger"><div className="dshxf-note">数据桥错误：{err}</div></div>
        : null}
      <div className="dshxf-card">
        <div className="dshxf-card-head">
          <h3 className="dshxf-h">常驻记忆</h3>
          <span className="dshxf-tag">
            {core ? `${core.entries?.length ?? 0} 条 · ${core.tokens} tokens` : "加载中…"}
          </span>
        </div>
        <p className="dshxf-note">
          每轮都会作为系统提示词注入，不依赖检索。段名 <code>{core?.section ?? "memory:core"}</code>，顺序 <code>{String(core?.order ?? 10150)}</code>。
        </p>
        <pre className="dshxf-pre">{core?.text || "（暂无常驻记忆）"}</pre>
      </div>
      <div className="dshxf-card">
        <h3 className="dshxf-h">记忆总量</h3>
        <div className="dshxf-stats">
          <div className="dshxf-stat">
            <b>{String(stats?.total ?? 0)}</b>
            <span>条活跃</span>
          </div>
          {["core", "weekly", "recent"].map((k) =>
            <div className="dshxf-stat" key={k}>
              <b>{String(layers[k] ?? 0)}</b>
              <span>{k}</span>
            </div>
          )}
        </div>
        <p className="dshxf-note">
          记忆的增删改查请在对话里用工具：memory_core_retrieve / memory_core_add_fact / memory_core_read / memory_core_forget / memory_core_update / memory_core_restore。
        </p>
      </div>
    </div>
  );
}
