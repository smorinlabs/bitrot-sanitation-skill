// brot plugin for DeepSeek Harness (dsh, @deepseek-ai/cordis, zero dependencies).
// Install globally via ~/.dsh/cordis.patch.yml or per-profile as a dsh.bundle
// (`dsh plugin --profile <name> add ./plugins/brot/deepseek-harness`).
// Runs in-process in the dsh Host (outside workspace shell sandboxes) and pipes
// JSON payloads to `brot hook deepseek-harness <event>` on stdin. Missing brot,
// spawn failures, and malformed stdout fail open; only an explicit pre-tool
// guard `"deny"` blocks a raw delete.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export const name = "brot";

const MAX_OUTPUT_CHARS = 65_536;
const HEAD_OUTPUT_CHARS = Math.floor((MAX_OUTPUT_CHARS - 1) / 2);
const TAIL_OUTPUT_CHARS = MAX_OUTPUT_CHARS - 1 - HEAD_OUTPUT_CHARS;
const HOOK_TIMEOUT_MS = 2000;
const KILL_GRACE_MS = 250;
const MAX_MAP_ENTRIES = 256;
const SESSION_FORMAT_VERSION = 4;

// Mirror packages/session/session-persistence-jsonl/src/format.ts.
function encodeSegment(raw) {
  if (!raw) return "";
  if (raw === ".") return "~002E";
  if (raw === "..") return "~002E~002E";
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    const ch = raw[i];
    if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch;
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
    }
  }
  return out;
}

function projectKey(cwd) {
  let readable = "";
  let separatorRun = false;
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i);
    const ch = cwd[i];
    if (ch === "/" || ch === "\\" || ch === ":") {
      if (!separatorRun) readable += "-";
      separatorRun = true;
    } else if (ch !== "~" && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch;
      separatorRun = false;
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, "0")}`;
      separatorRun = false;
    }
  }
  const slug = readable.replace(/^-+/, "") || "root";
  return `--${slug.slice(0, 251)}--`;
}

function resolveDshHome() {
  const raw = process.env.DSH_HOME;
  if (!raw || !raw.trim()) return join(homedir(), ".dsh");
  if (raw === "~") return homedir();
  if (raw.startsWith("~/")) return join(homedir(), raw.slice(2));
  return raw;
}

function computeTranscriptPath(cwd, sessionId) {
  if (typeof sessionId !== "string" || !sessionId) return undefined;
  const home = resolveDshHome();
  if (!isAbsolute(home)) return undefined;
  const sessionsRoot = join(home, "sessions");
  // Opt-in SQLite persistence shares one database file across all sessions.
  if (existsSync(join(sessionsRoot, ".segments", "sessions.sqlite"))) return undefined;
  const proj = cwd ? projectKey(cwd) : "_no-cwd";
  const dir = join(sessionsRoot, proj, encodeSegment(sessionId));
  const compressed = join(dir, `session.v${SESSION_FORMAT_VERSION}.jsonl.zstd`);
  const plain = join(dir, `session.v${SESSION_FORMAT_VERSION}.jsonl`);
  if (!existsSync(compressed) && existsSync(plain)) return plain;
  return compressed;
}

function makeContextMessage(text) {
  return Object.freeze({
    id: randomUUID(),
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text })]),
    source: Object.freeze({ kind: "brot" }),
  });
}

function capText(text) {
  if (typeof text !== "string") return undefined;
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  // Keep both leading output and trailing output (PR URLs, PTY exit trailers)
  // within MAX_OUTPUT_CHARS including the newline separator.
  return `${text.slice(0, HEAD_OUTPUT_CHARS)}\n${text.slice(-TAIL_OUTPUT_CHARS)}`;
}

function resolveCwd(ctx, session) {
  let cwd;
  try {
    const wd = ctx?.get?.("workingDirectory") ?? ctx?.workingDirectory;
    if (wd && typeof wd.get === "function" && session) cwd = wd.get(session);
  } catch {}
  if (typeof cwd !== "string" || !isAbsolute(cwd)) {
    const headerCwd = session?.header?.cwd;
    cwd = typeof headerCwd === "string" && isAbsolute(headerCwd) ? headerCwd : undefined;
  }
  return cwd;
}

function lookupAgent(ctx, sessionId) {
  try {
    const agents = ctx?.get?.("agents") ?? ctx?.agents;
    if (agents && typeof agents.get === "function") return agents.get(sessionId);
  } catch {}
  return undefined;
}

function sessionIdOf(session) {
  const id = session?.header?.id ?? session?.id;
  return typeof id === "string" && id ? id : undefined;
}

function isRemoteHost(exec) {
  const host = exec?.host;
  if (host === undefined || host === null || host === false) return false;
  if (typeof host === "string") return host.length > 0;
  return true;
}

function setBounded(map, key, value) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  while (map.size >= MAX_MAP_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function trimToolInput(tool, args) {
  if (!args || typeof args !== "object") return {};
  if (tool === "bash" || tool === "pwsh") {
    const out = {};
    if (typeof args.command === "string") out.command = args.command;
    if (typeof args.workdir === "string") out.workdir = args.workdir;
    return out;
  }
  if (tool === "write") {
    return typeof args.file_path === "string" ? { file_path: args.file_path } : {};
  }
  if (tool === "str_replace_editor") {
    const out = {};
    if (typeof args.command === "string") out.command = args.command;
    if (typeof args.path === "string") out.path = args.path;
    return out;
  }
  return {};
}

function trimToolResult(tool, result) {
  if (!result || typeof result !== "object") return { isError: true };
  const isError = Boolean(result.isError);
  if (tool === "write") {
    const out = { isError };
    if (result.value && typeof result.value === "object") {
      const val = {};
      if (typeof result.value.path === "string") val.path = result.value.path;
      if (typeof result.value.operation === "string") val.operation = result.value.operation;
      out.value = val;
    }
    if (result.meta && typeof result.meta === "object") {
      const meta = {};
      if (typeof result.meta.path === "string") meta.path = result.meta.path;
      if (typeof result.meta.operation === "string") meta.operation = result.meta.operation;
      out.meta = meta;
    }
    return out;
  }
  if (tool === "str_replace_editor") {
    return { isError };
  }
  // bash / pwsh
  const out = { isError };
  if (typeof result.value === "string") {
    out.value = capText(result.value);
  } else if (result.value && typeof result.value === "object") {
    const v = result.value;
    const val = {};
    for (const k of ["kind", "cwd", "exitCode", "signal", "timedOut", "aborted"]) {
      if (v[k] !== undefined) val[k] = v[k];
    }
    if (v.sandbox && typeof v.sandbox === "object" && typeof v.sandbox.denied === "boolean") {
      val.sandbox = { denied: v.sandbox.denied };
    }
    if (v.stdout && typeof v.stdout === "object" && typeof v.stdout.text === "string") {
      val.stdout = { text: capText(v.stdout.text) };
    }
    out.value = val;
  }
  if (result.meta && typeof result.meta === "object" && typeof result.meta.cwd === "string") {
    out.meta = { cwd: result.meta.cwd };
  }
  if (out.value === undefined && Array.isArray(result.content)) {
    const texts = [];
    let total = 0;
    for (const block of result.content) {
      if (block && block.type === "text" && typeof block.text === "string" && total < MAX_OUTPUT_CHARS) {
        const piece = block.text.slice(0, MAX_OUTPUT_CHARS - total);
        texts.push({ type: "text", text: piece });
        total += piece.length;
      }
    }
    if (texts.length > 0) out.content = texts;
  }
  return out;
}

function parseJsonLine(out) {
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

function brot(event, payload, wait) {
  let input;
  try {
    input = JSON.stringify(payload);
  } catch {
    return Promise.resolve("");
  }
  return new Promise((resolve) => {
    let settled = false;
    let exited = false;
    let timer;
    let killTimer;
    const clearTimers = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (killTimer !== undefined) {
        clearTimeout(killTimer);
        killTimer = undefined;
      }
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      resolve(value);
    };
    try {
      const p = spawn("brot", ["hook", "deepseek-harness", event], {
        stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"],
        env: { ...process.env, PLUGIN_ROOT: import.meta.dirname },
      });
      timer = setTimeout(() => {
        try {
          p.kill("SIGTERM");
        } catch {}
        if (!exited) {
          killTimer = setTimeout(() => {
            if (exited) return;
            try {
              p.kill("SIGKILL");
            } catch {}
          }, KILL_GRACE_MS);
          killTimer.unref?.();
        }
        finish("");
      }, HOOK_TIMEOUT_MS);
      timer.unref?.();
      let out = "";
      p.on("error", () => {
        exited = true;
        clearTimers();
        finish("");
      });
      if (wait && p.stdout) p.stdout.on("data", (d) => (out += d));
      p.on("close", () => {
        exited = true;
        clearTimers();
        finish(wait ? out : "");
      });
      if (p.stdin) {
        p.stdin.on("error", () => {});
        p.stdin.end(input);
      }
    } catch {
      exited = true;
      clearTimers();
      finish(""); // brot missing or failed: never break the session (DG-01)
    }
  });
}

export function apply(ctx) {
  const pendingWarnings = new Map(); // callId -> warn text
  const subagentCwds = new Map(); // runId -> cwd
  let disposed = false;

  ctx.effect?.(() => () => {
    disposed = true;
    pendingWarnings.clear();
    subagentCwds.clear();
  });

  ctx.on("agent/created", async ({ agent, source } = {}) => {
    const session = agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const header = session?.header;
    const cwd = resolveCwd(ctx, session);
    const transcriptPath = computeTranscriptPath(cwd, sessionId);
    const payload = {
      sessionId,
      ...(typeof source === "string" && source ? { source } : {}),
      ...(typeof header?.origin === "string" && header.origin ? { origin: header.origin } : {}),
      ...(header?.isSeeded === true ? { isSeeded: true } : {}),
      ...(typeof header?.parentSession === "string" && header.parentSession
        ? { parentSession: header.parentSession }
        : {}),
      ...(cwd ? { cwd } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
    };
    if (header?.origin === "subagent") {
      void brot("session-start", payload, false);
      return;
    }
    const out = await brot("session-start", payload, true);
    if (disposed) return;
    const parsed = parseJsonLine(out);
    if (parsed && typeof parsed.context === "string" && parsed.context) {
      try {
        agent?.inject?.(makeContextMessage(parsed.context));
      } catch {}
    }
  });

  ctx.on("agent/disposed", ({ agent } = {}) => {
    const session = agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const cwd = resolveCwd(ctx, session);
    void brot("session-end", { sessionId, reason: "disposed", ...(cwd ? { cwd } : {}) }, false);
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (!exec || isRemoteHost(exec) || (exec.name !== "bash" && exec.name !== "pwsh")) {
      return next();
    }
    const session = exec.agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return next();
    const cwd = resolveCwd(ctx, session);
    const payload = {
      sessionId,
      ...(typeof exec.callId === "string" && exec.callId ? { callId: exec.callId } : {}),
      tool: exec.name,
      ...(cwd ? { cwd } : {}),
      input: trimToolInput(exec.name, exec.arguments),
    };
    const out = await brot("pre-tool", payload, true);
    const parsed = parseJsonLine(out);
    if (parsed?.decision === "deny") {
      return {
        kind: "deny",
        reason:
          typeof parsed.reason === "string" && parsed.reason
            ? parsed.reason
            : "command blocked by pre-tool guard",
      };
    }
    if (parsed?.decision === "warn") {
      const msg =
        (typeof parsed.context === "string" && parsed.context) ||
        (typeof parsed.reason === "string" && parsed.reason) ||
        "";
      if (msg && typeof exec.callId === "string" && exec.callId) {
        setBounded(pendingWarnings, exec.callId, msg);
      }
    }
    return next();
  });

  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const callId = typeof exec?.callId === "string" ? exec.callId : undefined;
    const warn = callId ? pendingWarnings.get(callId) : undefined;
    if (warn !== undefined) pendingWarnings.delete(callId);
    const downstream = await next();
    if (!warn || !downstream || typeof downstream !== "object") return downstream;
    const prev = Array.isArray(downstream.additionalContexts) ? downstream.additionalContexts : [];
    return {
      ...downstream,
      additionalContexts: [makeContextMessage(warn), ...prev],
    };
  });

  ctx.on("tools/result", (exec, result) => {
    if (typeof exec?.callId === "string") pendingWarnings.delete(exec.callId);
    if (!exec || isRemoteHost(exec)) return;
    const tool = exec.name;
    if (tool !== "bash" && tool !== "pwsh" && tool !== "write" && tool !== "str_replace_editor") {
      return;
    }
    if (tool === "str_replace_editor" && exec.arguments?.command !== "create") return;
    const session = exec.agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const cwd = resolveCwd(ctx, session);
    const payload = {
      sessionId,
      ...(typeof exec.callId === "string" && exec.callId ? { callId: exec.callId } : {}),
      tool,
      ...(cwd ? { cwd } : {}),
      input: trimToolInput(tool, exec.arguments),
      result: trimToolResult(tool, result),
    };
    void brot("tool-after", payload, false);
  });

  ctx.on("subagent/start", (info) => {
    if (!info || typeof info.parentSessionId !== "string" || typeof info.id !== "string") return;
    const child = lookupAgent(ctx, info.id);
    const parent = lookupAgent(ctx, info.parentSessionId);
    const cwd = resolveCwd(ctx, child?.session) ?? resolveCwd(ctx, parent?.session);
    if (cwd && typeof info.runId === "string") setBounded(subagentCwds, info.runId, cwd);
    const payload = {
      parentSessionId: info.parentSessionId,
      id: info.id,
      ...(typeof info.provider === "string" && info.provider ? { provider: info.provider } : {}),
      ...(typeof info.runId === "string" && info.runId ? { runId: info.runId } : {}),
      ...(cwd ? { cwd } : {}),
    };
    void brot("subagent-start", payload, false);
  });

  ctx.on("subagent/end", (info) => {
    if (!info || typeof info.parentSessionId !== "string" || typeof info.id !== "string") return;
    let cwd;
    if (typeof info.runId === "string") {
      cwd = subagentCwds.get(info.runId);
      subagentCwds.delete(info.runId);
    }
    if (!cwd) {
      const parent = lookupAgent(ctx, info.parentSessionId);
      cwd = resolveCwd(ctx, parent?.session);
    }
    const payload = {
      parentSessionId: info.parentSessionId,
      id: info.id,
      ...(typeof info.provider === "string" && info.provider ? { provider: info.provider } : {}),
      ...(typeof info.runId === "string" && info.runId ? { runId: info.runId } : {}),
      ...(typeof info.stopReason === "string" && info.stopReason
        ? { stopReason: info.stopReason }
        : {}),
      ...(cwd ? { cwd } : {}),
    };
    void brot("subagent-stop", payload, false);
  });

  ctx.on("session/event", (session, event) => {
    if (!event || event.type !== "compaction/end" || event.data?.error) return;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const cwd = resolveCwd(ctx, session);
    const payload = { sessionId, ...(cwd ? { cwd } : {}) };
    // Never invoke agent.inject synchronously inside a session/event listener.
    queueMicrotask(() => {
      if (disposed) return;
      void brot("post-compact", payload, true).then((out) => {
        if (disposed) return;
        const parsed = parseJsonLine(out);
        if (parsed && typeof parsed.context === "string" && parsed.context) {
          const agent = lookupAgent(ctx, sessionId);
          try {
            agent?.inject?.(makeContextMessage(parsed.context));
          } catch {}
        }
      });
    });
  });
}

export default { name, apply };
