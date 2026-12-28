// brot plugin for DeepSeek Harness (dsh, @deepseek-ai/cordis, "v": 2 hook envelope, zero dependencies).
// Install globally via ~/.dsh/cordis.patch.yml or per-profile as a dsh.bundle
// (`dsh plugin --profile <name> add ./plugins/brot/deepseek-harness`).
// Runs in-process in the dsh Host (outside workspace shell sandboxes) and emits
// structured `"v": 2` stdin JSON envelopes to `brot hook deepseek-harness <event>`,
// offloading multi-instance deduplication, `same-instance-clear` lineage, and
// instance shutdown ownership to brot/SQLite. Missing brot, spawn failures,
// timeouts, and malformed stdout fail open; only an explicit pre-tool guard
// `"deny"` blocks a raw delete.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

export const name = "brot";

const MAX_OUTPUT_CHARS = 65_536;
const HEAD_OUTPUT_CHARS = Math.floor((MAX_OUTPUT_CHARS - 1) / 2);
const TAIL_OUTPUT_CHARS = MAX_OUTPUT_CHARS - 1 - HEAD_OUTPUT_CHARS;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 16 * 1024;
const MAX_WARNING_BYTES = 8192;
const HOOK_TIMEOUT_MS = 2000;
const KILL_GRACE_MS = 250;
const MAX_MAP_ENTRIES = 256;
const SESSION_FORMAT_VERSION = 4;

const PLUGIN_ROOT = (() => {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    try {
      return dirname(realpathSync(selfPath));
    } catch {
      return dirname(selfPath);
    }
  } catch {
    return import.meta.dirname || "";
  }
})();

const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
const absDir = (v) => (typeof v === "string" && isAbsolute(v) ? v : undefined);
const spawnEnv = () =>
  !PLUGIN_ROOT || process.env.PLUGIN_ROOT ? undefined : { ...process.env, PLUGIN_ROOT };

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

function truncateUtf8(s, maxBytes) {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function safePrefix(s, len) {
  if (len <= 0) return "";
  if (len < s.length) {
    const prev = s.charCodeAt(len - 1);
    const next = s.charCodeAt(len);
    if (prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
      len -= 1;
    }
  }
  return s.slice(0, len);
}

function capText(text) {
  if (typeof text !== "string" || text.length === 0) return undefined;
  if (text.length <= MAX_OUTPUT_CHARS) return text;
  // Keep both leading output and trailing output (PR URLs, PTY exit trailers)
  // within MAX_OUTPUT_CHARS, snapping cuts to newline boundaries and protecting surrogates.
  let headEnd = HEAD_OUTPUT_CHARS;
  const headNl = text.lastIndexOf("\n", headEnd);
  if (headNl > 0) headEnd = headNl;
  else if (text.charCodeAt(headEnd - 1) >= 0xd800 && text.charCodeAt(headEnd - 1) <= 0xdbff) {
    headEnd -= 1;
  }
  let tailStart = text.length - TAIL_OUTPUT_CHARS;
  const tailNl = text.indexOf("\n", tailStart);
  if (tailNl !== -1 && tailNl + 1 < text.length) tailStart = tailNl + 1;
  else if (text.charCodeAt(tailStart) >= 0xdc00 && text.charCodeAt(tailStart) <= 0xdfff) {
    tailStart += 1;
  }
  return `${text.slice(0, headEnd)}\n${text.slice(tailStart)}`;
}

function fitEnvelopeToByteLimit(payload, maxBytes = MAX_PAYLOAD_BYTES) {
  const initial = JSON.stringify(payload);
  if (Buffer.byteLength(initial, "utf8") <= maxBytes) return payload;
  const ev = payload?.evidence;
  if (!ev || typeof ev !== "object" || Array.isArray(ev)) return payload;
  if (typeof ev.output !== "string" || ev.output.length === 0) return payload;

  const { output: rawOutput, ...restEvidence } = ev;
  if (
    Buffer.byteLength(JSON.stringify({ ...payload, evidence: { ...restEvidence, output: "" } }), "utf8") >
    maxBytes
  ) {
    return { ...payload, evidence: restEvidence };
  }

  let lo = 0;
  let hi = rawOutput.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = safePrefix(rawOutput, mid);
    const bytes = Buffer.byteLength(
      JSON.stringify({ ...payload, evidence: { ...restEvidence, output: candidate } }),
      "utf8",
    );
    if (bytes <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const trimmed = safePrefix(rawOutput, lo);
  return trimmed
    ? { ...payload, evidence: { ...restEvidence, output: trimmed } }
    : { ...payload, evidence: restEvidence };
}

function resolveCwd(ctx, session) {
  let cwd;
  try {
    const wd = ctx?.get?.("workingDirectory") ?? ctx?.workingDirectory;
    if (wd && typeof wd.get === "function" && session) cwd = wd.get(session);
  } catch {}
  return absDir(cwd) || absDir(session?.header?.cwd);
}

function lookupAgent(ctx, sessionId) {
  try {
    const agents = ctx?.get?.("agents") ?? ctx?.agents;
    if (agents && typeof agents.get === "function") return agents.get(sessionId);
  } catch {}
  return undefined;
}

function sessionIdOf(session) {
  return str(session?.header?.id) || str(session?.id);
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

// Mirror `crates/core/src/hook/deepseek_harness.rs` persistent PTY trailer parsing.
function persistentPtyStatus(output) {
  const lines = output.split(/\r?\n/);
  let line = "";
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i].trim();
    if (trimmed) {
      line = trimmed;
      break;
    }
  }
  if (!line) return { failed: false };
  if (
    line === "[Command timed out or OOM]" ||
    line.startsWith("[shell killed by signal:") ||
    line.startsWith("[shell exited:")
  ) {
    return { failed: true };
  }
  for (const prefix of ["[Command finished with exit code ", "[exit code: "]) {
    if (line.startsWith(prefix) && line.endsWith("]")) {
      const raw = line.slice(prefix.length, -1).trim();
      if (/^-?\d+$/.test(raw)) {
        const n = Number(raw);
        if (Number.isSafeInteger(n)) return { failed: n !== 0, exitCode: n };
      }
    }
  }
  return { failed: false };
}

function extractShellOutput(result) {
  const val = result && typeof result === "object" ? result.value : undefined;
  if (val && typeof val === "object" && typeof val.stdout?.text === "string" && val.stdout.text) {
    return capText(val.stdout.text);
  }
  if (typeof val === "string" && val.length > 0) {
    return capText(val);
  }
  if (!Array.isArray(result?.content)) return undefined;
  const texts = [];
  let total = 0;
  for (const block of result.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text) {
      texts.push(block.text);
      total += block.text.length;
    }
  }
  if (texts.length === 0) return undefined;
  if (total <= MAX_OUTPUT_CHARS) return capText(texts.join(""));
  let head = "";
  for (const t of texts) {
    if (head.length > HEAD_OUTPUT_CHARS) break;
    head += t.slice(0, HEAD_OUTPUT_CHARS + 1 - head.length);
  }
  let tail = "";
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (tail.length > TAIL_OUTPUT_CHARS) break;
    const t = texts[i];
    const need = TAIL_OUTPUT_CHARS + 1 - tail.length;
    tail = (t.length > need ? t.slice(-need) : t) + tail;
  }
  return capText(`${head}\n${tail}`);
}

function buildShellEvidence(exec, result) {
  const command = str(exec?.arguments?.command);
  const rawWorkdir = str(exec?.arguments?.workdir);
  const val = result && typeof result === "object" ? result.value : undefined;
  const resultAbsCwd =
    absDir(val && typeof val === "object" ? val.cwd : undefined) || absDir(result?.meta?.cwd);
  // Preserve relative `input.workdir` as unknown unless `dsh` resolved an absolute result cwd.
  const toolCwd = rawWorkdir
    ? absDir(rawWorkdir) || resultAbsCwd || rawWorkdir
    : resultAbsCwd || undefined;

  const succeeded = Boolean(result && typeof result === "object" && result.isError === false);
  let failed = true;
  let exitKnown = !succeeded;
  let exitCode;
  let pending = false;

  if (val && typeof val === "object" && !Array.isArray(val)) {
    const kind = str(val.kind);
    const isBackground = kind === "background" || kind === "promoted";
    if (Number.isSafeInteger(val.exitCode)) exitCode = val.exitCode;
    const exitOk = exitCode === 0;
    const noSignal = val.signal === undefined || val.signal === null || val.signal === "";
    const notTimedOut = val.timedOut !== true;
    const notAborted = val.aborted !== true;
    const notSandboxDenied = val.sandbox?.denied !== true;
    const kindOk = !kind || kind === "foreground";
    const valueFailed =
      isBackground || !kindOk || !(exitOk && noSignal && notTimedOut && notAborted && notSandboxDenied);
    failed = !succeeded || valueFailed;
    exitKnown = !isBackground && (!succeeded || exitCode !== undefined);
    pending = isBackground;
  } else if (typeof val === "string") {
    const pty = persistentPtyStatus(val);
    if (pty.exitCode !== undefined) exitCode = pty.exitCode;
    failed = !succeeded || pty.failed;
    exitKnown = true;
  }

  const output = extractShellOutput(result);
  return {
    kind: "shell",
    ...(command ? { command } : {}),
    ...(toolCwd ? { cwd: toolCwd } : {}),
    ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
    failed,
    exit_known: exitKnown,
    ...(pending ? { pending: true } : {}),
    ...(output ? { output } : {}),
  };
}

function buildEnvelope(instanceId, event, { session, callId, cwd, evidence, harnessFields } = {}) {
  const env = { v: 2 };
  if (session) env.session = session;
  env.instance_id = instanceId;
  if (callId) env.call_id = callId;
  const cleanCwd = absDir(cwd);
  if (cleanCwd) env.cwd = cleanCwd;
  if (Number.isInteger(process.pid) && process.pid > 0) env.pid = process.pid;
  env.event = event;
  env.evidence = evidence || {};
  env.harness_fields = harnessFields || {};
  return env;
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

function makeDeadline(killFn, onExpire) {
  let exited = false;
  let killTimer;
  const timer = setTimeout(() => {
    try {
      killFn("SIGTERM");
    } catch {}
    if (!exited) {
      killTimer = setTimeout(() => {
        if (!exited) {
          try {
            killFn("SIGKILL");
          } catch {}
        }
      }, KILL_GRACE_MS);
      killTimer.unref?.();
    }
    onExpire();
  }, HOOK_TIMEOUT_MS);
  timer.unref?.();
  return () => {
    exited = true;
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  };
}

function brot(event, payload, wait) {
  let input;
  try {
    input = JSON.stringify(fitEnvelopeToByteLimit(payload));
  } catch {
    return Promise.resolve("");
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    try {
      const env = spawnEnv();
      const opts = { stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"] };
      if (env) opts.env = env;
      const p = spawn("brot", ["hook", "deepseek-harness", event], opts);
      const stop = makeDeadline((sig) => p.kill(sig), () => finish(""));
      const chunks = [];
      let outBytes = 0;
      p.on("error", () => {
        stop();
        finish("");
      });
      if (wait && p.stdout) {
        p.stdout.on("data", (d) => {
          if (outBytes >= MAX_STDOUT_BYTES) return;
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8");
          const rem = MAX_STDOUT_BYTES - outBytes;
          chunks.push(buf.length <= rem ? buf : buf.subarray(0, rem));
          outBytes += Math.min(buf.length, rem);
        });
      }
      p.on("close", () => {
        stop();
        finish(wait ? Buffer.concat(chunks).toString("utf8") : "");
      });
      if (p.stdin) {
        p.stdin.on("error", () => {});
        p.stdin.end(input);
      }
    } catch {
      finish(""); // brot missing or failed: never break the session (DG-01)
    }
  });
}

export function apply(ctx) {
  const instanceId = randomUUID();
  const pendingWarnings = new Map(); // callId -> warn text
  const subagentCwds = new Map(); // runId -> cwd
  let disposed = false;
  let seenAnySession = false;

  const send = (event, fields, wait) => brot(event, buildEnvelope(instanceId, event, fields), wait);

  ctx.effect?.(() => () => {
    if (disposed) return Promise.resolve();
    disposed = true;
    pendingWarnings.clear();
    subagentCwds.clear();
    if (!seenAnySession) return Promise.resolve();
    return send(
      "session-end",
      {
        evidence: { scope: "instance", reason: "shutdown" },
        harnessFields: { event_type: "dispose" },
      },
      false,
    );
  });

  ctx.on("agent/created", async (ev = {}) => {
    if (disposed) return;
    const { agent, source } = ev;
    const session = agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    seenAnySession = true;
    const header = session?.header;
    const cwd = resolveCwd(ctx, session);
    const transcriptPath = computeTranscriptPath(cwd, sessionId);
    const rawSource = str(source);
    const origin = str(header?.origin);
    const parentSession = str(header?.parentSession);
    const clearedFrom = str(ev?.clearedFrom) || str(header?.clearedFrom);
    const harnessFields = {
      event_type: "agent/created",
      ...(rawSource ? { source: rawSource } : {}),
      ...(origin ? { origin } : {}),
      ...(header?.isSeeded === true ? { is_seeded: true } : {}),
    };

    if (origin === "subagent") {
      const evidence =
        parentSession && parentSession !== sessionId
          ? {
              is_subagent: true,
              parent_session: parentSession,
              agent_type: "subagent",
              ...(transcriptPath ? { transcript: transcriptPath } : {}),
            }
          : {
              is_subagent: true,
              source: "startup",
              ...(transcriptPath ? { transcript: transcriptPath } : {}),
            };
      void send("session-start", { session: sessionId, cwd, evidence, harnessFields }, false);
      return;
    }

    const isFork =
      origin === "side" || origin === "rewind" || (header?.isSeeded === true && rawSource !== "resume");
    const evSource = isFork ? "fork" : rawSource || "startup";
    const forkedFrom = parentSession && parentSession !== sessionId ? parentSession : undefined;
    const cleanClearedFrom = clearedFrom && clearedFrom !== sessionId ? clearedFrom : undefined;
    const out = await send(
      "session-start",
      {
        session: sessionId,
        cwd,
        evidence: {
          source: evSource,
          ...(forkedFrom ? { forked_from: forkedFrom } : {}),
          ...(cleanClearedFrom ? { cleared_from: cleanClearedFrom } : {}),
          ...(transcriptPath ? { transcript: transcriptPath } : {}),
        },
        harnessFields,
      },
      true,
    );
    if (disposed) return;
    const parsed = parseJsonLine(out);
    if (parsed && typeof parsed.context === "string" && parsed.context) {
      try {
        agent?.inject?.(makeContextMessage(parsed.context));
      } catch {}
    }
  });

  ctx.on("agent/disposed", ({ agent } = {}) => {
    if (disposed) return;
    const session = agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    const cwd = resolveCwd(ctx, session);
    void send(
      "session-end",
      {
        session: sessionId,
        cwd,
        evidence: { reason: "disposed" },
        harnessFields: { event_type: "agent/disposed" },
      },
      false,
    );
  });

  ctx.on("tools/pre-execute", async (exec, next) => {
    if (disposed || !exec || isRemoteHost(exec) || (exec.name !== "bash" && exec.name !== "pwsh")) {
      return next();
    }
    const session = exec.agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return next();
    seenAnySession = true;
    const cwd = resolveCwd(ctx, session);
    const callId = str(exec.callId);
    const command = str(exec.arguments?.command);
    const workdir = str(exec.arguments?.workdir);
    const out = await send(
      "pre-tool",
      {
        session: sessionId,
        callId,
        cwd,
        evidence: {
          kind: "shell",
          ...(command ? { command } : {}),
          ...(workdir ? { cwd: workdir } : {}),
        },
        harnessFields: {
          event_type: "tools/pre-execute",
          tool: exec.name,
        },
      },
      true,
    );
    if (disposed) return next();
    const parsed = parseJsonLine(out);
    if (parsed?.decision === "deny") {
      return {
        kind: "deny",
        reason: str(parsed.reason) || "command blocked by pre-tool guard",
      };
    }
    if (parsed?.decision === "warn") {
      const msg = str(parsed.context) || str(parsed.reason);
      if (msg && callId) {
        setBounded(pendingWarnings, callId, truncateUtf8(msg, MAX_WARNING_BYTES));
      }
    }
    return next();
  });

  ctx.on("tools/post-execute", async (exec, _result, next) => {
    const callId = str(exec?.callId);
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
    if (disposed || !exec || isRemoteHost(exec)) return;
    const tool = exec.name;
    if (tool !== "bash" && tool !== "pwsh" && tool !== "write" && tool !== "str_replace_editor") {
      return;
    }
    if (tool === "str_replace_editor" && exec.arguments?.command !== "create") return;
    const session = exec.agent?.session;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    seenAnySession = true;
    const cwd = resolveCwd(ctx, session);
    const callId = str(exec.callId);
    const succeeded = Boolean(result && typeof result === "object" && result.isError === false);

    let evidence;
    let harnessFields;
    if (tool === "bash" || tool === "pwsh") {
      evidence = buildShellEvidence(exec, result);
      harnessFields = { event_type: "tools/result", tool };
    } else if (tool === "write") {
      const val = result && typeof result === "object" ? result.value : undefined;
      const rawPath =
        str(val && typeof val === "object" ? val.path : undefined) ||
        str(result?.meta?.path) ||
        str(exec.arguments?.file_path);
      const op =
        str(val && typeof val === "object" ? val.operation : undefined) ||
        str(result?.meta?.operation);
      const change = op === "create" ? "created" : op === "update" ? "modified" : "unknown";
      evidence = {
        kind: "file-write",
        ...(rawPath ? { path: rawPath } : {}),
        change,
        failed: !succeeded,
      };
      harnessFields = {
        event_type: "tools/result",
        tool: "write",
        ...(op ? { operation: op } : {}),
      };
    } else {
      const rawPath = str(exec.arguments?.path);
      evidence = {
        kind: "file-write",
        ...(rawPath ? { path: rawPath } : {}),
        change: "created",
        failed: !succeeded,
      };
      harnessFields = {
        event_type: "tools/result",
        tool: "str_replace_editor",
        command: "create",
      };
    }

    void send("tool-after", { session: sessionId, callId, cwd, evidence, harnessFields }, false);
  });

  ctx.on("subagent/start", (info) => {
    const parentSessionId = str(info?.parentSessionId);
    const childId = str(info?.id);
    if (disposed || !parentSessionId || !childId) {
      return;
    }
    seenAnySession = true;
    const child = lookupAgent(ctx, childId);
    const parent = lookupAgent(ctx, parentSessionId);
    const cwd = resolveCwd(ctx, child?.session) ?? resolveCwd(ctx, parent?.session);
    const runId = str(info.runId);
    const provider = str(info.provider);
    if (cwd && runId) setBounded(subagentCwds, runId, cwd);
    void send(
      "subagent-start",
      {
        session: parentSessionId,
        cwd,
        evidence: {
          child: childId,
          ...(provider ? { agent_type: provider } : {}),
        },
        harnessFields: {
          event_type: "subagent/start",
          ...(runId ? { run_id: runId } : {}),
        },
      },
      false,
    );
  });

  ctx.on("subagent/end", (info) => {
    const parentSessionId = str(info?.parentSessionId);
    const childId = str(info?.id);
    if (disposed || !parentSessionId || !childId) {
      return;
    }
    const runId = str(info.runId);
    let cwd;
    if (runId) {
      cwd = subagentCwds.get(runId);
      subagentCwds.delete(runId);
    }
    if (!cwd) {
      const parent = lookupAgent(ctx, parentSessionId);
      cwd = resolveCwd(ctx, parent?.session);
    }
    const provider = str(info.provider);
    const stopReason = str(info.stopReason);
    void send(
      "subagent-stop",
      {
        session: parentSessionId,
        cwd,
        evidence: {
          child: childId,
          ...(stopReason ? { reason: stopReason } : {}),
        },
        harnessFields: {
          event_type: "subagent/end",
          ...(provider ? { provider } : {}),
          ...(runId ? { run_id: runId } : {}),
          ...(stopReason ? { stop_reason: stopReason } : {}),
        },
      },
      false,
    );
  });

  ctx.on("session/event", (session, event) => {
    if (disposed || !event || event.type !== "compaction/end" || event.data?.error) return;
    const sessionId = sessionIdOf(session);
    if (!sessionId) return;
    seenAnySession = true;
    const cwd = resolveCwd(ctx, session);
    // Never invoke agent.inject synchronously inside a session/event listener.
    queueMicrotask(() => {
      if (disposed) return;
      void send(
        "post-compact",
        {
          session: sessionId,
          cwd,
          evidence: {},
          harnessFields: {
            event_type: "session/event",
            session_event: "compaction/end",
          },
        },
        true,
      ).then((out) => {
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
