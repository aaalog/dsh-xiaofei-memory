// lib/index.js — dsh-xiaofei-memory plugin entry.
// A headless, async, self-evolving long-term memory engine for DeepSeek Harness.
// DSH plugin contract: export { name, inject, Config, apply }.

import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import z from "@deepseek-ai/schemastery";

import { openMemoryDb, closeMemoryDb, countMemories, countLayerSince, addMemory, metaGet, metaSet, touchAccessed, withTransaction, restoreMemory, archiveMemory, isSeedMemoryId, updateMemoryText, SOUL_DIGEST_ID, searchMemories } from "./db.js";
import { retrieveForPrompt } from "./retrieval.js";
import { isRoleEnabled, roleIdsForAgent } from "./roles.js";
import { claimLease, releaseLease } from "./lease.js";
import { buildLlmCaller } from "./llm-call.js";
import { CaptureTracker, makeLlmExtractor } from "./capture.js";
import { FeedbackManager } from "./feedback.js";
import { runNightlySleep } from "./sleep.js";
import { detectCorrection } from "./correction.js";
import { watermarkReached } from "./sleep-trigger.js";
import { getMemoryStats, searchMemory, previewRecall, triggerNightlySleep, listSoulMemories, previewCoreMemory, getMemoryGraph, recordSleepRun, getSleepLog } from "./console.js";
import { registerCoreMemory } from "./core-memory.js";
import { resolveMemoryRef, shortMemoryId } from "./memory-index.js";

export const name = "dsh-xiaofei-memory";

// We require the tools service (for the retrieve/addFact tools) and access the
// session/agent and llm via event payloads and optional ctx.get, so the plugin
// stays loadable even when those optional services are absent.
export const inject = ["tools"];

/**
 * Retention in milliseconds.
 *
 * `Number(x) || 0` turned an invalid setting into "delete immediately", which is
 * the most destructive interpretation available. Anything unusable falls back to
 * the documented default instead.
 */
function retentionMs(days) {
  const value = Number(days);
  const safe = Number.isFinite(value) && value >= 0 ? value : 7;
  return safe * 24 * 60 * 60 * 1000;
}

export const Config = z.object({
  /** Master switch: false disables injection, capture, sleep, and tools. */
  enabled: z.boolean().default(true),
  /** Override the SQLite path. Default: $DSH_HOME/plugin-data/dsh-xiaofei-memory/memory.sqlite. */
  dbPath: z.string().required(false),
  /** Independent extraction model name (PRD 4.1); requires useLlmExtraction. Volatile = editable in the console. */
  extractionModel: z.string().default("deepseek-chat").volatile(),
  /** Whether to use the LLM-backed extractor (default heuristic keeps it dependency-free). */
  useLlmExtraction: z.boolean().default(false),
  /**
   * Provider route for the extraction/summariser model. Empty means "discover
   * the provider that advertises `extractionModel`", which can pick a route
   * whose key is not configured when several providers advertise the same
   * model. Set it to pin one.
   */
  extractionProvider: z.string().default("").volatile(),
  /**
   * Gate the nightly summariser separately from capture extraction.
   *
   * Turning on `useLlmExtraction` also sends every captured turn through the
   * model. Distillation only needs one call per group at 03:00, so it gets its
   * own switch: verification and real use do not have to pay the per-turn cost.
   */
  enableSleepSummarizer: z.boolean().default(false).volatile(),
  /** Damp factor applied on correction (PRD 4.3). */
  dampFactor: z.number().default(0.85),
  /** Time decay factor (PRD 4.2). */
  timeDecayFactor: z.number().default(0.01),
  /** 1-hop graph diffusion on/off (PRD 4.2). */
  enableGraphRecall: z.boolean().default(true),
  /** Nightly sleep hour, 0-23 (PRD 4.3). Volatile = editable in the console. */
  /**
   * How long a retired memory stays recoverable before the nightly pass deletes
   * it physically. A supersede decision can be wrong, and it used to be gone the
   * same night.
   */
  archiveRetentionDays: z.number().default(7).volatile(),
  sleepTimeHour: z.number().default(3).volatile(),
  /**
   * Recent-layer size that queues a distillation pass right after a capture.
   * The clock-based pass stays as a fallback; this is what makes the metabolism
   * follow the machine's actual use instead of waiting for an hour it may sleep
   * through.
   */
  sleepWatermark: z.number().default(50).volatile(),
  /** Minimum time between two queued passes, to stop a busy day from hammering. */
  sleepMinIntervalMs: z.number().default(6 * 60 * 60 * 1000).volatile(),
  /** Max tokens for a single recall injection (PRD 4.2). */
  maxRecallTokens: z.number().default(1200),
  /** Default role namespace when the session carries none. */
  roleId: z.string().default("global"),
  /** Tools whose execution counts as a correction signal (default none = opt-in). */
  correctionTools: z.array(z.string()).default([]),
  /** Always-on core memory: register a stable subset of core memories in the system prompt. */
  enableCoreMemory: z.boolean().default(true),
  /** Token budget for the always-on section (kept small: it is paid on every request). */
  coreMemoryMaxTokens: z.number().default(650),
  /** Per-item character cap for an always-on memory. */
  coreMemoryMaxItemChars: z.number().default(300),
  /** Minimum strength for a memory to be promoted to always-on. */
  coreMemoryMinStrength: z.number().default(1.0),
  /**
   * Restrict the always-on block to `pinned` rows (identity: the seeds plus
   * facts recorded through memory_core_add_fact). Off restores the old
   * "strongest and newest core rows" behaviour, which let captured chat fill
   * the budget and push identity out.
   */
  coreMemoryPinnedOnly: z.boolean().default(true),
  /** Second tier: a compact catalogue of memories that did not fit in full. */
  enableMemoryIndex: z.boolean().default(true),
  /** Token budget for the catalogue lines. */
  memoryIndexMaxTokens: z.number().default(200),
  /** Maximum catalogue entries. */
  memoryIndexLimit: z.number().default(40),
  /** Max primary recalls per injection. */
  recallLimit: z.number().default(8),
  /** Relevance floor for auto-injection: share of the query's bigrams that must
   *  appear in a memory before it is injected (0 disables the floor). */
  recallMinSim: z.number().default(0.3),
  /** Role registry for the management console. Volatile = editable in the console. */
  /**
   * Role namespaces. `enabled: false` switches a namespace off for real:
   * capture stops writing to it, retrieval and the always-on block stop reading
   * it, and an agent whose session role is disabled falls back to `global`.
   * Unknown namespaces stay enabled.
   */
  roles: z.array(z.object({
    id: z.string().required(),
    name: z.string().required(),
    description: z.string().default(""),
    enabled: z.boolean().default(true),
  })).default([
    { id: "global", name: "全局", description: "跨角色共享的核心记忆", enabled: true },
    { id: "companion", name: "小肥鱼", description: "陪伴与情绪价值", enabled: true },
    { id: "work-assistant", name: "开发A", description: "任务流转与多角色协作", enabled: true },
  ]).volatile(),
});

// Injected by build.mjs. The fallback keeps source-mode runs working.
const BUILD_STAMP = typeof __DSHXF_BUILD__ === "string" ? __DSHXF_BUILD__ : "dev";

const LAST_SLEEP_KEY = "meta.lastSleepAt";
const RECALL_STATS_KEY = "meta.recallStats";
const EMPTY_RECALL_STATS = '{"count":0,"corrections":0}';

/** Read the recall counters, tolerating a missing or corrupted meta value. */
function readRecallStats(db) {
  try {
    const raw = metaGet(db, RECALL_STATS_KEY);
    if (!raw) return { count: 0, corrections: 0 };
    const parsed = JSON.parse(raw);
    return {
      count: Math.max(0, Number(parsed?.count) || 0),
      corrections: Math.max(0, Number(parsed?.corrections) || 0),
    };
  } catch {
    return { count: 0, corrections: 0 };
  }
}

/**
 * Accumulate recall counters between sleep passes. These are the only inputs
 * the nightly pass reads; without them the correction ratio means nothing (it used
 * to always read 0, so every night was a no-op).
 */
function bumpRecallStats(db, delta = {}) {
  const addCount = Math.max(0, Number(delta.count) || 0);
  const addCorrections = Math.max(0, Number(delta.corrections) || 0);
  if (addCount === 0 && addCorrections === 0) return;
  try {
    // Read-modify-write on a meta row. Synchronous SQLite makes that safe inside
    // one process, but two DSH windows would read the same value and one
    // increment would vanish.
    withTransaction(db, () => {
      const current = readRecallStats(db);
      metaSet(db, RECALL_STATS_KEY, JSON.stringify({
        count: current.count + addCount,
        corrections: current.corrections + addCorrections,
      }));
    });
  } catch { /* counters are advisory; never break the turn */ }
}

function defaultDbPath() {
  const home = process.env.DSH_HOME || join(homedir(), ".dsh");
  return join(home, "plugin-data", "dsh-xiaofei-memory", "memory.sqlite");
}

export async function apply(ctx, config) {
  // Unwrap schemastery `.volatile()` accessors (settings-editable fields) into
  // plain values so the rest of the engine can read them normally.
  //
  // Every key is visited rather than a hand-written list. The list rotted: when
  // `extractionProvider` was added it stayed an accessor object and reached the
  // model adapter as the string "[object Object]" (NO_ADAPTER), while
  // `enableSleepSummarizer` stayed permanently truthy — false and true were the
  // same value — and `archiveRetentionDays` produced NaN. A future field cannot
  // reintroduce the bug this way.
  for (const key of Object.keys(config)) {
    const value = config[key];
    if (value && typeof value === "object" && typeof value.get === "function") {
      try { config[key] = value.get(); } catch { /* keep the accessor if frozen */ }
    }
  }
  if (!config.enabled) {
    ctx.logger?.info?.("dsh-xiaofei-memory: disabled by config");
    return;
  }

  const dbPath = config.dbPath || defaultDbPath();
  const db = openMemoryDb(dbPath);
  const logger = ctx.logger;
  logger?.info?.(`dsh-xiaofei-memory: opened ${dbPath} (${countMemories(db)} active memories)`);

  // --- Feedback manager -------------------------------------------------
  const feedback = new FeedbackManager({ db, dampFactor: config.dampFactor, logger });

  // Live role list: the settings section can rewrite it at runtime, so capture,
  // retrieval, the always-on block and the tools must all read this one value
  // rather than the config they were constructed with.
  let liveRoles = Array.isArray(config.roles) ? config.roles.map((r) => ({ ...r })) : [];

  // --- Capture tracker ---------------------------------------------------
  // Write-side role isolation: a captured memory must land in the role
  // namespace of the session it came from, not in the global default.
  const sessionRole = new Map(); // sessionId -> roleId
  // Reassigned after `doSleep` exists; the capture path calls it lazily.
  let maybeTriggerSleep = () => {};

  const tracker = new CaptureTracker({
    // A disabled role stops accepting captures. Silently dropping is right
    // here: the alternative is storing memories the owner asked not to keep.
    store: (args) => {
      if (!isRoleEnabled(liveRoles, args?.roleId)) return null;
      const written = addMemory(db, args);
      if (written) maybeTriggerSleep();
      return written;
    },
    roleOf: (sid) => sessionRole.get(sid) ?? config.roleId,
    logger,
    extractor: config.useLlmExtraction
      ? makeLlmExtractor(buildLlmCaller(ctx), { model: config.extractionModel })
      : null,
  });

  // --- Per-session recall state (for correction tracking) ----------------
  const lastInjected = new Map(); // sessionId -> memoryId[]

  // --- Pre-step retrieval injection (PRD 4.2) ---------------------------
  ctx.on("agent/pre-step", async ({ agent, messages, signal }, next) => {
    const decision = await next();
    try {
      if (signal?.aborted || !decision || decision.kind !== "enter") return decision;
      if (!decision.messages || decision.messages.length === 0) return decision;
      if (agent?.session?.header?.origin === "subagent") return decision;

      const userMsgs = decision.messages.filter((m) => m?.source?.kind === "user");
      if (userMsgs.length === 0) return decision;

      const query = userMsgs[userMsgs.length - 1]
        ?.content?.filter((b) => b?.type === "text")
        ?.map((b) => b?.text ?? "")
        ?.join(" ") ?? "";
      if (!query.trim()) return decision;

      const roleId = agent?.session?.header?.roleId ?? config.roleId;
      const sid = agent?.session?.id ?? "anon";

      // Correction damping, driven by the owner's own words.
      //
      // The damping machinery existed but had no source of signal: `correctionTools`
      // is empty by default, so `recallStats.corrections` could only ever be zero
      // and no memory was ever damped. The previous turn's injected ids are the
      // candidates — a correction is about what was just recalled.
      const previous = lastInjected.get(sid) ?? [];
      const correction = detectCorrection(query);
      if (correction.hit && previous.length > 0) {
        let damped = 0;
        for (const id of previous) {
          try { if (feedback.damp(id)) damped++; } catch { /* ignore */ }
        }
        if (damped > 0) {
          bumpRecallStats(db, { corrections: damped });
          logger?.info?.(`dsh-xiaofei-memory: correction detected (${correction.reason}); damped ${damped}/${previous.length} recalled memories`);
        }
      }

      const recall = retrieveForPrompt(db, {
        query,
        roleIds: [roleId, "global"],
        decay: config.timeDecayFactor,
        minSim: config.recallMinSim,
        enableGraphRecall: config.enableGraphRecall,
        maxTokens: config.maxRecallTokens,
        limit: config.recallLimit,
      });
      if (!recall) return decision;

      lastInjected.set(sid, recall.injectedIds);
      if (lastInjected.size > 500) {
        const oldest = lastInjected.keys().next().value;
        if (oldest !== undefined) lastInjected.delete(oldest);
      }
      for (const id of recall.injectedIds) touchAccessed(db, id);
      // Telemetry: how many memories were actually injected this turn.
      bumpRecallStats(db, { count: recall.injectedIds.length });

      // The host's constructor is preferred, but the package is an optional
      // peer. When it could not be imported the whole injection was abandoned,
      // which presents as "the plugin does nothing" while the write track keeps
      // filling the store. The message shape is just a user message carrying a
      // source tag, so build it locally when the peer is missing.
      let createUserMessage = null;
      try {
        ({ createUserMessage } = await import("@deepseek-ai/dsh-llm"));
      } catch { /* optional peer unavailable; use the local shape */ }
      const recallPayload = {
        content: [{ type: "text", text: recall.text }],
        source: { kind: "dsh-xiaofei-memory", form: "memory-recall", ids: recall.injectedIds },
      };
      const memoryMessage = typeof createUserMessage === "function"
        ? createUserMessage(recallPayload)
        : { role: "user", ...recallPayload, id: `dshxf-recall-${Date.now().toString(36)}` };
      const lastUser = userMsgs[userMsgs.length - 1];
      const rewritten = [...decision.messages];
      rewritten.splice(rewritten.indexOf(lastUser), 0, memoryMessage);
      return { ...decision, messages: rewritten };
    } catch (e) {
      try { logger?.warn?.(`dsh-xiaofei-memory: pre-step inject failed (fail-open): ${e?.message ?? e}`); } catch { /* ignore */ }
      return decision;
    }
  });

  // --- Session event capture (PRD 4.1) + correction (PRD 4.3) ------------
  ctx.on("session/event", (session, event) => {
    if (session?.header?.origin === "subagent") return;
    const sid = session?.id ?? "anon";
    // Remember the session's role so capture lands in the right namespace.
    sessionRole.set(sid, session?.header?.roleId ?? config.roleId);
    if (sessionRole.size > 500) {
      const oldest = sessionRole.keys().next().value;
      if (oldest !== undefined) sessionRole.delete(oldest);
    }
    const flushed = tracker.onEvent(sid, event);
    if (!flushed) return;
    // turn/end just flushed an async capture; nothing to do synchronously.
    void flushed;
  });

  // Correction damping via tools/result when a correction tool runs.
  if (config.correctionTools.length > 0) {
    const correctionSet = new Set(config.correctionTools);
    ctx.on("tools/result", (exec, result) => {
      try {
        if (result?.isError) return;
        const toolName = exec?.tool?.name ?? exec?.name;
        if (!toolName || !correctionSet.has(toolName)) return;
        const sid = exec?.session?.id ?? exec?.agent?.session?.id;
        const ids = lastInjected.get(sid);
        if (!ids || ids.length === 0) return;
        for (const id of ids) feedback.damp(id);
        // A correction against an injected set is the loop's second input.
        bumpRecallStats(db, { corrections: ids.length });
        logger?.info?.(`dsh-xiaofei-memory: correction via ${toolName}, damped ${ids.length} recalled memories`);
      } catch { /* ignore */ }
    });
  }

  // --- Always-on core memory (memory blocks) ----------------------------
  // Registered before the nightly-sleep block so the section exists from the
  // first step of every agent. Failures here must never stop the plugin.
  const disposeCoreMemory = await (async () => {
    if (!config.enableCoreMemory) return async () => {};
    try {
      return registerCoreMemory({
        ctx,
        db,
        config,
        // Role isolation: an agent's own roleId plus the shared global namespace.
        resolveRoleIds: (agent) => roleIdsForAgent(liveRoles, agent, config.roleId),
        logger,
      });
    } catch (e) {
      logger?.warn?.(`dsh-xiaofei-memory: core memory disabled after error: ${e?.message ?? e}`);
      return async () => {};
    }
  })();

  // --- Nightly sleep (PRD 4.3 + 4.4) ------------------------------------
  let sleepTimer = null;
  const scheduleSleep = () => {
    if (sleepTimer) clearTimeout(sleepTimer);
    const now = Date.now();
    const hour = config.sleepTimeHour;
    const next = new Date(now);
    next.setHours(hour, 0, 0, 0);
    if (next.getTime() <= now) next.setDate(next.getDate() + 1);
    sleepTimer = setTimeout(() => {
      void doSleep().finally(scheduleSleep);
    }, next.getTime() - now);
    if (typeof sleepTimer?.unref === "function") sleepTimer.unref();
  };

  /**
   * Claim the nightly pass so two processes cannot run it at once.
   *
   * The leases are recorded in `meta` and the claim itself is one transaction:
   * a review measured two processes running a full sleep plus VACUUM 1.19
   * seconds apart, which contends for the write lock for no benefit and
   * double-counts the log.
   */

  // Diagnostics for the LLM path. A silent null is what let the summariser stay
  // broken for weeks, so every failure is stamped where it can be read later
  // without a restart or a debugger.
  const llmErrors = [];
  const recordLlmError = (reason) => {
    try {
      llmErrors.push(reason);
      if (llmErrors.length > 8) llmErrors.shift();
      metaSet(db, "meta.lastLlmError", JSON.stringify({ at: Date.now(), reason, recent: llmErrors.slice(-4) }));
    } catch { /* diagnostics never break a pass */ }
  };

  const doSleep = async () => {
    // Manual triggers bypass the lease: the owner asked for this pass now.
    try {
      const summarize = buildSummarizer(ctx, config, recordLlmError);
      const stats = await runNightlySleep(db, { summarize, logger, lease: true, archiveRetentionMs: retentionMs(config.archiveRetentionDays) });
      // The scheduled pass runs unattended; without this it leaves no trace.
      recordSleepRun(db, stats);
      metaSet(db, LAST_SLEEP_KEY, Date.now());
      metaSet(db, RECALL_STATS_KEY, EMPTY_RECALL_STATS);
      logger?.info?.(`dsh-xiaofei-memory: nightly sleep done (${JSON.stringify(stats)})`);
    } catch (e) {
      try { logger?.warn?.(`dsh-xiaofei-memory: nightly sleep failed: ${e?.message ?? e}`); } catch { /* ignore */ }
    }
  };

  // Watermark: a capture that fills the recent layer queues a pass now.
  let sleepQueued = false;
  maybeTriggerSleep = () => {
    try {
      if (!config.enabled) return;
      const now = Date.now();
      const last = Number(metaGet(db, LAST_SLEEP_KEY) ?? 0);
      // Accumulation, not absolute size: a layer that is permanently large would
      // otherwise queue a pass after every capture and distil nothing.
      const pending = countLayerSince(db, "recent", last);
      if (!watermarkReached({
        pending,
        watermark: config.sleepWatermark,
        lastAt: last,
        now,
        minIntervalMs: config.sleepMinIntervalMs,
      })) return;
      if (sleepQueued) return;
      sleepQueued = true;
      queueMicrotask(() => {
        sleepQueued = false;
        void doSleep();
      });
      logger?.info?.(`dsh-xiaofei-memory: ${pending} new recent rows since the last pass; queued a distillation pass`);
    } catch { /* never block a turn */ }
  };

  // Compensation: run sleep on startup if it's been >24h since the last pass.
  const lastSleep = Number(metaGet(db, LAST_SLEEP_KEY) ?? 0);
  if (lastSleep === 0 || Date.now() - lastSleep > 24 * 3600 * 1000) {
    queueMicrotask(() => void doSleep());
  }
  scheduleSleep();

  // --- Settings panel registration (management console bridge) ----------
  // The client reads/writes the plugin Config through this section and calls
  // the data operations below through the memory-core service.
  const configWriter = (key, value) => { config[key] = value; };
  registerSettingsSection(ctx, { Config, config, liveRoles, setLiveRoles: (r) => { liveRoles = r; }, configWriter, logger });

  // --- Expose memory-core API (PRD 5.2) ---------------------------------
  const core = {
    retrieve(query, opts = {}) {
      return retrieveForPrompt(db, {
        query,
        roleIds: opts.roleIds ?? [config.roleId, "global"],
        decay: config.timeDecayFactor,
        minSim: opts.minSim ?? config.recallMinSim,
        enableGraphRecall: config.enableGraphRecall,
        maxTokens: opts.maxTokens ?? config.maxRecallTokens,
        limit: opts.limit ?? config.recallLimit,
      });
    },
    addFact({ content, roleId, layer = "recent", entities = [] }) {
      // A fact written explicitly at the core layer is identity by intent, so it
      // is pinned and therefore eligible for the always-on block. Everything
      // else stays unpinned and is reachable only through retrieval.
      const target = roleId ?? config.roleId;
      // A disabled namespace stops accepting writes here too; without this the
      // tool was the one path that could still fill a role the owner switched
      // off.
      if (!isRoleEnabled(liveRoles, target)) return null;
      return addMemory(db, {
        roleId: target,
        layer,
        content,
        entities,
        pinned: layer === "core",
      });
    },
    damp(id) {
      return feedback.damp(id);
    },
    stats() {
      return { active: countMemories(db) };
    },
    // --- Management console API ---
    getAllRoles() {
      return liveRoles.map((r) => ({ ...r }));
    },
    updateRoles(roles) {
      const next = Array.isArray(roles)
        ? roles.map((r) => ({ id: String(r.id ?? ""), name: String(r.name ?? ""), description: String(r.description ?? ""), enabled: r.enabled !== false })).filter((r) => r.id && r.name)
        : [];
      liveRoles = next;
      configWriter("roles", next.map((r) => ({ ...r })));
      logger?.info?.(`dsh-xiaofei-memory: roles updated (${next.length})`);
      return next.map((r) => ({ ...r }));
    },
    getMemoryStats() {
      return getMemoryStats(db);
    },
    searchMemory(query, roleId) {
      return searchMemory(db, { query, roleId, decay: config.timeDecayFactor });
    },
    previewRecall(query, roleId) {
      return previewRecall(db, { query, roleId, maxTokens: config.maxRecallTokens });
    },
    triggerNightlySleep() {
      const summarize = buildSummarizer(ctx, config, recordLlmError);
      return triggerNightlySleep(db, { summarize, lease: true, archiveRetentionMs: retentionMs(config.archiveRetentionDays) });
    },
    listSoulMemories() {
      return listSoulMemories(db);
    },
    db,
  };
  ctx.provide("memory-core", core);

  // --- Management console service (bridged to the Web console) ----------
  ctx.provide("memoryConsole", {
    getAllRoles: () => liveRoles.map((r) => ({ ...r })),
    updateRoles: (roles) => core.updateRoles(roles),
    getMemoryStats: () => getMemoryStats(db),
    searchMemory: (query, roleId) => searchMemory(db, { query, roleId, decay: config.timeDecayFactor }),
    previewRecall: (query, roleId) => previewRecall(db, { query, roleId, maxTokens: config.maxRecallTokens }),
    triggerNightlySleep: () => core.triggerNightlySleep(),
    listSoulMemories: () => listSoulMemories(db),
    // Kept so an older client bundle does not fail on a missing service; it no
    // longer writes a temp log. The shipping client stopped calling it.
    probe() {
      return true;
    },
  });

  // --- Management console data bridge (HTTP) ----------------------------
  // The Web console cannot reach arbitrary host services: DSH exposes only
  // build-time generated Remote namespaces to the browser. So the console's
  // data operations travel over an owner-only, token-gated loopback route.
  // The random token is served to the page through a `global` index row and
  // is only used by this plugin's own bundle.
  const bridgeToken = randomBytes(16).toString("hex");
  try { metaSet(db, "bridge.token", bridgeToken); } catch { /* ignore */ }
  const setBridgeStatus = (status) => {
    try { metaSet(db, "bridge.status", status); } catch { /* ignore */ }
  };
  setBridgeStatus("waiting");
  // The client compares this against its own injected stamp. A mismatch means
  // the page was rebuilt but this process still runs the previous host module.
  try { metaSet(db, "bridge.build", BUILD_STAMP); } catch { /* ignore */ }

  const sendJson = (res, status, body) => {
    try {
      res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify(body));
    } catch { /* client already gone */ }
  };
  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1 << 20) { reject(new Error("payload too large")); try { req.destroy(); } catch { /* ignore */ } return; }
      chunks.push(chunk);
    });
    req.on("end", () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}); }
      catch { reject(new Error("invalid JSON body")); }
    });
    req.on("error", reject);
  });
  const runBridgeOp = async (op, args) => {
    switch (op) {
      case "stats": return getMemoryStats(db);
      case "sleeplog": return getSleepLog(db, { limit: Number(args?.limit) || 30 });
      case "search":
        return searchMemory(db, { query: String(args?.query ?? ""), roleId: args?.roleId ?? "all", decay: config.timeDecayFactor });
      case "preview":
        return previewRecall(db, { query: String(args?.query ?? ""), roleId: args?.roleId ?? "all", maxTokens: config.maxRecallTokens });
      case "build":
        // Answer from the running module, not from the database: a stale
        // process would happily read a newer value out of the file.
        return { build: BUILD_STAMP };
      case "graph":
        return getMemoryGraph(db, {
          roleId: String(args?.roleId ?? "all"),
          limit: Number(args?.limit) || 300,
        });
      case "core":
        // The always-on slice, rendered exactly as the prompt section does.
        return previewCoreMemory(db, {
          roleId: String(args?.roleId ?? config.roleId),
          maxTokens: config.coreMemoryMaxTokens,
          maxItemChars: config.coreMemoryMaxItemChars,
          minStrength: config.coreMemoryMinStrength,
          pinnedOnly: config.coreMemoryPinnedOnly !== false,
        });
      case "sleep": {
        const summarize = buildSummarizer(ctx, config, recordLlmError);
        return triggerNightlySleep(db, { summarize, lease: true, archiveRetentionMs: retentionMs(config.archiveRetentionDays) });
      }
      case "souls": return listSoulMemories(db);
      case "roles": return liveRoles.map((r) => ({ ...r }));
      case "updateRoles": return core.updateRoles(args?.roles);
      case "config":
        return {
          roles: liveRoles.map((r) => ({ ...r })),
          enabled: config.enabled,
          sleepTimeHour: config.sleepTimeHour,
          extractionModel: config.extractionModel,
        };
      default: throw new Error(`unknown op "${op}"`);
    }
  };

  // The page reads this token synchronously at boot (webserver index row).
  ctx.on("webserver/index-inject", (table) => {
    try { table.push({ kind: "global", name: "DSHXF_BRIDGE", value: { token: bridgeToken } }); } catch { /* ignore */ }
  });

  // webServer is NOT a hard inject dependency: the memory engine must also load
  // in headless compositions without one. This optional inject waits for the
  // service, so a profile whose web server loads after this plugin still gets
  // the route (a plain ctx.get() at apply time returns undefined there).
  try {
    ctx.inject(["webServer"], (injected) => {
      let webServer;
      try { webServer = typeof injected.get === "function" ? injected.get("webServer") : undefined; } catch { /* ignore */ }
      webServer ??= injected.webServer;
      if (!webServer || typeof webServer.register !== "function") {
        setBridgeStatus("no-service");
        logger?.warn?.("dsh-xiaofei-memory: console data bridge skipped (no webServer.register)");
        return;
      }
      let disposeBridge;
      try {
        disposeBridge = webServer.register({
          kind: "exact",
          path: "/dshxf/bridge",
          handler: (req, res) => {
            void (async () => {
              try {
                if (req.method === "GET") {
                  sendJson(res, 200, { ok: true, bridge: "dsh-xiaofei-memory" });
                  return;
                }
                if (req.method !== "POST") { sendJson(res, 405, { ok: false, error: "method not allowed" }); return; }
                // Owner-only: the page's request carries the DSH browser/desktop
                // session cookie, and connection.admit() is the same gate the
                // /api bridge uses. The injected token stays as a fallback for
                // compositions that mount a web server without a connection.
                // The injected token is a bearer credential for this panel,
                // so it is checked FIRST. Asking `connection.admit()` first
                // meant a client holding a valid token — a script, a future
                // CLI, anything without the browser's session cookie — was
                // rejected before its token was ever read, while the cookie-less
                // path is exactly what the token exists for. The cookie check
                // remains for the browser.
                const presented = String(req.headers["x-dshxf-token"] ?? "");
                let authorized = presented.length > 0 && presented === bridgeToken;
                if (!authorized) {
                  let connection;
                  try { connection = typeof ctx.get === "function" ? ctx.get("connection") : undefined; } catch { /* ignore */ }
                  if (connection && typeof connection.admit === "function") {
                    let admission;
                    try { admission = connection.admit(req); } catch { admission = undefined; }
                    if (admission !== undefined && !("rejection" in admission)) authorized = true;
                  }
                }
                if (!authorized) {
                  sendJson(res, 401, { ok: false, error: "unauthorized" });
                  return;
                }
                const body = await readBody(req);
                const result = await runBridgeOp(String(body?.op ?? ""), body?.args ?? {});
                sendJson(res, 200, { ok: true, result });
              } catch (e) {
                sendJson(res, 400, { ok: false, error: String(e?.message ?? e) });
              }
            })();
          },
        });
      } catch (e) {
        setBridgeStatus(`error:${String(e?.message ?? e).slice(0, 120)}`);
        logger?.warn?.(`dsh-xiaofei-memory: console data bridge register failed: ${e?.message ?? e}`);
        return;
      }
      setBridgeStatus("mounted");
      logger?.info?.("dsh-xiaofei-memory: console data bridge mounted at /dshxf/bridge");
      return () => { try { disposeBridge?.(); } catch { /* ignore */ } };
    });
  } catch (e) {
    logger?.warn?.(`dsh-xiaofei-memory: console data bridge unavailable: ${e?.message ?? e}`);
  }

  // --- Tools: expose retrieve + addFact ---------------------------------
  const disposeRetrieve = ctx.tools.register({
    name: "memory_core_retrieve",
    description: "从长期记忆中检索与当前问题相关的记忆，返回可注入的 <memory-recall> 文本。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "检索查询（当前用户问题或关键词）。" },
        limit: { type: "integer", default: 8, description: "主检索条数上限。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          recalled: { type: "integer" },
          text: { type: "string" },
        },
      },
      // The recalled text IS the result of an explicit retrieve call; the old
      // render only pointed at the auto-injected block, which cost the caller
      // the whole payload.
      render: (_args, v) => [{ type: "text", text: v?.ok ? (v.text || "（没有命中记忆）") : "检索失败。" }],
    },
    async execute(args, exec) {
      const recall = retrieveForPrompt(db, {
        query: args?.query,
        // The caller's own namespace, not the configured default: an agent
        // working in another role used to read global only.
        roleIds: roleIdsForAgent(liveRoles, exec?.agent, config.roleId),
        decay: config.timeDecayFactor,
        minSim: config.recallMinSim,
        enableGraphRecall: config.enableGraphRecall,
        maxTokens: config.maxRecallTokens,
        limit: args?.limit ?? config.recallLimit,
      });
      return { ok: recall !== null, recalled: recall?.recalled ?? 0, text: recall?.text ?? "" };
    },
  });
  const disposeAddFact = ctx.tools.register({
    name: "memory_core_add_fact",
    description: "向长期记忆写入一条事实（供外部调用，等同 memory_remember）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["content"],
      properties: {
        content: { type: "string", description: "记忆正文。" },
        roleId: { type: "string", description: "角色命名空间，默认 global。" },
        layer: { type: "string", enum: ["core", "weekly", "recent"], default: "recent" },
        entities: { type: "array", items: { type: "string" }, description: "实体列表。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          id: { type: "string" },
          merged: { type: "boolean" },
        },
      },
      render: (_args, v) => [{
        type: "text",
        text: v?.ok
          ? `已写入（${v?.id?.slice(-6) ?? ""}）${v?.merged ? "，已合并到已有条目" : ""}。`
          : "写入失败。",
      }],
    },
    async execute(args, exec) {
      // Through the service method, not addMemory: this is what carries the
      // "core means pinned" rule, so a fact the model records as identity
      // actually reaches the always-on block. Writing straight to addMemory
      // stored it unpinned, where the block never showed it.
      const own = exec?.agent?.session?.header?.roleId;
      const requested = String(args?.roleId ?? "").trim();
      // An agent may address its own namespace or the shared one; asking for a
      // different role silently wrote across the boundary.
      const roleId = requested && (requested === own || requested === "global" || own === undefined)
        ? requested
        : (own ?? config.roleId);
      const res = core.addFact({
        roleId,
        layer: args?.layer ?? "recent",
        content: args?.content,
        entities: Array.isArray(args?.entities) ? args.entities : [],
      });
      if (!res) return { ok: false };
      return { ok: true, id: res?.id, merged: res?.merged ?? false };
    },
  });

  // Expand one catalogue entry to its full text. This is the other half of
  // progressive disclosure: the always-on block carries the catalogue, this
  // tool fetches the body only when the model decides it needs it.
  const disposeRead = ctx.tools.register({
    name: "memory_core_read",
    description: "按 id 读取一条长期记忆的完整内容（id 见系统提示词中的「记忆索引」）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "记忆 id，可传索引里的短 id 或完整 id。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          id: { type: "string" },
          layer: { type: "string" },
          roleId: { type: "string" },
          strength: { type: "number" },
          content: { type: "string" },
          archived: { type: "boolean" },
          supersededBy: { type: "string" },
          preview: { type: "string" },
        },
      },
      render: (_args, v) => [{
        type: "text",
        text: v?.ok
          ? `[${v.layer} · ${v.roleId} · s=${Number(v.strength).toFixed(2)}] ${v.content}`
          : v?.archived
            ? `该记忆已归档${v.supersededBy ? `（被 ${v.supersededBy} 取代）` : ""}，可调用 memory_core_restore 恢复：${v.preview ?? ""}`
            : "未找到该记忆（可能已归档或 id 有歧义）。",
      }],
    },
    async execute(args, exec) {
      // Knowing a short id used to be enough to read any role's memory.
      const roleIds = roleIdsForAgent(liveRoles, exec?.agent, config.roleId);
      const row = resolveMemoryRef(db, args?.id, { roleIds });
      if (!row) {
        // Not active: say so and offer the way back instead of a dead end.
        const retired = resolveMemoryRef(db, args?.id, { roleIds, includeArchived: true });
        if (retired && retired.status !== "active") {
          return {
            ok: false,
            archived: true,
            id: String(retired.id),
            supersededBy: retired.superseded_by ? String(retired.superseded_by) : undefined,
            preview: String(retired.content ?? "").slice(0, 120),
          };
        }
        return { ok: false };
      }
      return {
        ok: true,
        id: String(row.id),
        layer: String(row.layer),
        roleId: String(row.role_id),
        strength: Number(row.strength) || 0,
        content: String(row.content ?? ""),
      };
    },
  });

  const disposeRestore = ctx.tools.register({
    name: "memory_core_restore",
    description: "恢复一条在保留期内被归档（取代）的长期记忆。归档超过保留期的记忆无法恢复。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id"],
      properties: {
        id: { type: "string", description: "记忆 id 或索引里的短 id。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          id: { type: "string" },
          reason: { type: "string" },
          content: { type: "string" },
        },
      },
      render: (_args, v) => [{
        type: "text",
        text: v?.ok
          ? `已恢复（${String(v.id).slice(-6)}）：${String(v.content ?? "").slice(0, 120)}`
          : v?.reason === "already-active"
            ? "该记忆本来就是活跃状态，无需恢复。"
            : v?.reason === "expired"
              ? "该记忆的保留期已过，无法恢复。"
              : "未找到该记忆。",
      }],
    },
    async execute(args, exec) {
      const roleIds = roleIdsForAgent(liveRoles, exec?.agent, config.roleId);
      const row = resolveMemoryRef(db, args?.id, { roleIds, includeArchived: true });
      if (!row) return { ok: false, reason: "not-found" };
      if (row.status === "active") return { ok: true, id: String(row.id), reason: "already-active", content: String(row.content ?? "") };

      // Only inside the retention window: past it the row was either deleted
      // already or is about to be, and "restoring" it would promise something
      // the next nightly pass takes back.
      const window = retentionMs(config.archiveRetentionDays);
      const retiredAt = Number(row.archived_at) || 0;
      if (retiredAt > 0 && Date.now() - retiredAt > window) {
        return { ok: false, reason: "expired", id: String(row.id) };
      }
      const restored = restoreMemory(db, row.id);
      if (!restored) return { ok: false, reason: "not-found" };
      return { ok: true, id: String(row.id), content: String(row.content ?? "") };
    },
  });

  const disposeForget = ctx.tools.register({
    name: "memory_core_forget",
    description: "遗忘一条或多条长期记忆。默认只列出将受影响的行（dryRun），确认后才归档；归档在保留期内可恢复。",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        query: { type: "string", description: "按关键词查找要遗忘的记忆（dryRun 阶段用）。" },
        ids: {
          type: "array",
          items: { type: "string" },
          description: "要遗忘的记忆 id 列表。第一段 dryRun 会返回它们；确认时传回同一批。",
        },
        confirm: { type: "boolean", description: "true 才真正归档。缺省 false = 只预览。" },
        limit: { type: "number", description: "dryRun 最多列出几条，默认 5。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          dryRun: { type: "boolean" },
          reason: { type: "string" },
          archived: { type: "array", items: { type: "string" } },
          matches: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                id: { type: "string" },
                short: { type: "string" },
                layer: { type: "string" },
                roleId: { type: "string" },
                preview: { type: "string" },
              },
            },
          },
          skipped: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              properties: { id: { type: "string" }, reason: { type: "string" } },
            },
          },
        },
      },
      render: (_args, v) => [{
        type: "text",
        text: v?.dryRun
          ? (v.matches?.length
            ? `将要遗忘 ${v.matches.length} 条（尚未执行）：\n${v.matches.map((m) => `- [${m.layer}] ${m.short} ${m.preview}`).join("\n")}\n确认请带 ids 和 confirm:true 再调一次。`
            : "没有匹配到记忆。")
          : v?.ok
            ? `已归档 ${v.archived?.length ?? 0} 条${v.skipped?.length ? `，跳过 ${v.skipped.length} 条（${v.skipped.map((s) => s.reason).join("/")}）` : ""}。`
            : `未执行：${v?.reason ?? "未知原因"}`,
      }],
    },
    async execute(args, exec) {
      const roleIds = roleIdsForAgent(liveRoles, exec?.agent, config.roleId);
      const ids = Array.isArray(args?.ids) ? args.ids.map((x) => String(x ?? "").trim()).filter(Boolean) : [];

      // Second stage: archive exactly what the preview listed.
      if (args?.confirm === true) {
        if (ids.length === 0) return { ok: false, dryRun: false, reason: "ids-required" };
        const archived = [];
        const skipped = [];
        for (const ref of ids) {
          const row = resolveMemoryRef(db, ref, { roleIds });
          if (!row) { skipped.push({ id: ref, reason: "not-found" }); continue; }
          if (isSeedMemoryId(row.id)) { skipped.push({ id: row.id, reason: "seed" }); continue; }
          if (row.id === SOUL_DIGEST_ID) { skipped.push({ id: row.id, reason: "identity" }); continue; }
          if (row.status !== "active") { skipped.push({ id: row.id, reason: "already-archived" }); continue; }
          archiveMemory(db, row.id);
          archived.push(row.id);
        }
        logger?.info?.(`dsh-xiaofei-memory: forget archived ${archived.length}, skipped ${skipped.length}`);
        return { ok: archived.length > 0, dryRun: false, archived, skipped };
      }

      // First stage: preview only. Nothing is written.
      const rows = [];
      if (ids.length > 0) {
        for (const ref of ids) {
          const row = resolveMemoryRef(db, ref, { roleIds });
          if (row) rows.push(row);
        }
      } else {
        const query = String(args?.query ?? "").trim();
        if (!query) return { ok: false, dryRun: true, reason: "query-or-ids-required" };
        const limit = Math.max(1, Math.min(10, Number(args?.limit) || 5));
        rows.push(...searchMemories(db, query, roleIds, { limit, minSim: 0.2 }));
      }
      return {
        ok: true,
        dryRun: true,
        matches: rows.map((r) => ({
          id: String(r.id),
          short: shortMemoryId(r.id),
          layer: String(r.layer ?? ""),
          roleId: String(r.role_id ?? ""),
          preview: String(r.content ?? "").slice(0, 80),
        })),
      };
    },
  });

  const disposeUpdate = ctx.tools.register({
    name: "memory_core_update",
    description: "改写一条长期记忆的正文（保持同一条记忆：id、溯源与创建时间不变）。",
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["id", "content"],
      properties: {
        id: { type: "string", description: "记忆 id 或索引里的短 id。" },
        content: { type: "string", description: "新的正文。" },
      },
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        required: ["ok"],
        properties: {
          ok: { type: "boolean" },
          id: { type: "string" },
          reason: { type: "string" },
          content: { type: "string" },
        },
      },
      render: (_args, v) => [{
        type: "text",
        text: v?.ok
          ? `已更新（${String(v.id).slice(-6)}）：${String(v.content ?? "").slice(0, 120)}`
          : v?.reason === "archived"
            ? "该记忆已归档，请先 memory_core_restore。"
            : v?.reason === "not-found"
              ? "未找到该记忆。"
              : `未更新：${v?.reason ?? "未知原因"}`,
      }],
    },
    async execute(args, exec) {
      const roleIds = roleIdsForAgent(liveRoles, exec?.agent, config.roleId);
      const row = resolveMemoryRef(db, args?.id, { roleIds });
      if (!row) return { ok: false, reason: "not-found" };
      if (row.status !== "active") return { ok: false, reason: "archived", id: String(row.id) };
      const res = updateMemoryText(db, row.id, args?.content);
      if (!res.ok) return { ok: false, reason: res.reason, id: String(row.id) };
      return { ok: true, id: String(row.id), content: res.content };
    },
  });

  // --- Cleanup -----------------------------------------------------------
  ctx.effect(() => () => {
    if (sleepTimer) clearTimeout(sleepTimer);
    feedback.dispose();
    if (typeof disposeRetrieve === "function") disposeRetrieve();
    if (typeof disposeRestore === "function") disposeRestore();
    if (typeof disposeForget === "function") disposeForget();
    if (typeof disposeUpdate === "function") disposeUpdate();
    if (typeof disposeAddFact === "function") disposeAddFact();
    if (typeof disposeRead === "function") disposeRead();
    // Unregister per-agent prompt sections before the database goes away, so a
    // late render can never touch a closed handle.
    try { void disposeCoreMemory?.(); } catch { /* already disposed */ }
    closeMemoryDb(db);
  });
}

/** Build a minimal LLM caller from ctx.llm if present; else null. */
/**
 * Build the nightly summariser when either switch asks for one.
 *
 * `useLlmExtraction` implies it, keeping the old behaviour; `enableSleepSummarizer`
 * enables distillation alone.
 */
function buildSummarizer(ctx, config, onError) {
  if (!config.enableSleepSummarizer && !config.useLlmExtraction) return null;
  const callLlm = buildLlmCaller(ctx, { onError, provider: config.extractionProvider });
  // `buildLlmCaller` returning null already reported why through onError.
  return buildSleepSummarizer(callLlm, config.extractionModel);
}


/** Build a sleep summarizer that calls the LLM once per distillation group. */
function buildSleepSummarizer(callLlm, model) {
  if (typeof callLlm !== "function") return null;
  return async (texts) => {
    const prompt = `把下面这几条相关记忆压缩成一句不超过100字的要点（保留核心实体与因果，不要列举）：
${texts.join("\n")}`;
    return callLlm(prompt, { model });
  };
}

/**
 * Register a settings section so the Web console can read/write the plugin
 * Config through ctx.settings. Falls back to a no-op when the settings
 * service is unavailable, so the host still loads.
 */
function registerSettingsSection(ctx, { Config, config, liveRoles, setLiveRoles, configWriter, logger }) {
  let settings;
  try {
    settings = typeof ctx.get === "function" ? ctx.get("settings") : ctx.settings;
  } catch {
    settings = undefined;
  }
  if (!settings) {
    logger?.warn?.("dsh-xiaofei-memory: settings service unavailable; console config write disabled");
    return;
  }
  const ns = "dsh-xiaofei-memory";
  const entry = { ...config, roles: liveRoles };
  const hooks = {
    onChange: () => {},
    setSource: (getter) => {
      // Reflect settings writes back into the live config snapshot.
      const read = () => {
        try { return getter(); } catch { return undefined; }
      };
      const applyValue = (v) => {
        if (!v || typeof v !== "object") return;
        for (const [k, val] of Object.entries(v)) {
          if (k === "roles" && Array.isArray(val)) {
            setLiveRoles(val.map((r) => ({ ...r })));
          } else if (k in config) {
            config[k] = val;
          }
        }
      };
      configWriter._readSource = read;
      applyValue(read());
    },
  };
  try {
    if (typeof settings.installSection === "function") {
      settings.installSection(ctx, ns, Config, entry, hooks);
      logger?.info?.("dsh-xiaofei-memory: settings section registered (installSection)");
      return;
    }
    if (typeof settings.register === "function") {
      settings.register(ns, Config, { base: entry, validate: hooks });
      logger?.info?.("dsh-xiaofei-memory: settings section registered (register)");
      return;
    }
    logger?.warn?.("dsh-xiaofei-memory: settings service lacks installSection/register");
  } catch (e) {
    logger?.warn?.(`dsh-xiaofei-memory: settings section registration failed: ${e?.message ?? e}`);
  }
}
