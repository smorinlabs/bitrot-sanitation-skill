// brot plugin for OpenCode (V2 server plugin, "v": 2 hook envelope, no dependencies).
// Install: `opencode plugin add 'github:smorinlabs/bitrot-sanitation-skill#main::path:plugins/brot/opencode'`,
// `brot skill install --harness opencode`, or symlink into ~/.config/opencode/plugins/.
// Emits structured `"v": 2` stdin JSON envelopes to `brot hook opencode <event>`,
// offloading multi-instance deduplication, `/clear` lineage (`same-instance-clear`),
// and shutdown ownership to brot/SQLite. Missing brot, spawn failures, timeouts, and
// malformed stdout fail open; only an explicit pre-tool `"deny"` throws into OpenCode.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MAX_PENDING_ITEMS = 4;
const MAX_PENDING_BYTES = 8192;
const MAX_PENDING_SESSIONS = 128;
const MAX_TRACKED_SESSIONS = 512;
const MAX_WRITE_STAT_KEYS = 256;
const MAX_OUTPUT_CHARS = 65_536;
const HEAD_OUTPUT_CHARS = Math.floor((MAX_OUTPUT_CHARS - 1) / 2);
const TAIL_OUTPUT_CHARS = MAX_OUTPUT_CHARS - 1 - HEAD_OUTPUT_CHARS;
const MAX_STDOUT_BYTES = 16 * 1024;
const HOOK_TIMEOUT_MS = 2000;
const KILL_GRACE_MS = 250;

const pluginRoot = (() => {
  try {
    return path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
  } catch {
    try { return path.dirname(fileURLToPath(import.meta.url)); } catch { return ""; }
  }
})();

const str = (v) => (typeof v === "string" && v.length > 0 ? v : undefined);
const absDir = (v) => (typeof v === "string" && path.isAbsolute(v) ? v : "");
const callIdOf = (e) => str(e?.id) || str(e?.callID) || str(e?.call_id);
const spawnEnv = () =>
  !pluginRoot || process.env.PLUGIN_ROOT ? undefined : { ...process.env, PLUGIN_ROOT: pluginRoot };

function exitCodeOf(e) {
  const a = e?.result?.output?.exitCode;
  if (Number.isSafeInteger(a)) return a;
  const b = e?.result?.metadata?.exit;
  return Number.isSafeInteger(b) ? b : undefined;
}

function capOutput(text) {
  if (!text || text.length <= MAX_OUTPUT_CHARS) return text || undefined;
  let headEnd = HEAD_OUTPUT_CHARS;
  const headNl = text.lastIndexOf("\n", headEnd);
  if (headNl > 0) headEnd = headNl;
  else if (text.charCodeAt(headEnd - 1) >= 0xd800 && text.charCodeAt(headEnd - 1) <= 0xdbff) headEnd -= 1;
  let tailStart = text.length - TAIL_OUTPUT_CHARS;
  const tailNl = text.indexOf("\n", tailStart);
  if (tailNl !== -1 && tailNl + 1 < text.length) tailStart = tailNl + 1;
  else if (text.charCodeAt(tailStart) >= 0xdc00 && text.charCodeAt(tailStart) <= 0xdfff) tailStart += 1;
  return `${text.slice(0, headEnd)}\n${text.slice(tailStart)}`;
}

const shellOutputOf = (e) => capOutput(str(e?.result?.output?.output) || str(e?.result?.content?.[0]?.text));

function setBounded(map, key, value, max) {
  if (!key) return;
  if (map.has(key)) map.delete(key);
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function addBounded(set, value, max) {
  if (!value) return;
  if (set.has(value)) set.delete(value);
  while (set.size >= max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  set.add(value);
}

function truncateUtf8(s, maxBytes) {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

function parseJsonObject(out) {
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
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

function makeDeadline(killFn, onExpire) {
  let exited = false;
  let killTimer;
  const timer = setTimeout(() => {
    try { killFn("SIGTERM"); } catch {}
    if (!exited) {
      killTimer = setTimeout(() => {
        if (!exited) try { killFn("SIGKILL"); } catch {}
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

async function readStreamBounded(stream, maxBytes) {
  if (!stream) return "";
  if (typeof stream.getReader !== "function") return (await new Response(stream).text()).slice(0, maxBytes);
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      const buf = Buffer.isBuffer(value)
        ? value
        : value instanceof Uint8Array
          ? Buffer.from(value.buffer, value.byteOffset, value.byteLength)
          : Buffer.from(String(value), "utf8");
      const rem = maxBytes - total;
      chunks.push(buf.length <= rem ? buf : buf.subarray(0, rem));
      total += Math.min(buf.length, rem);
      if (total >= maxBytes) {
        try { await reader.cancel(); } catch {}
        break;
      }
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function brot(event, payload, wait) {
  try {
    const input = JSON.stringify(payload);
    if (typeof input !== "string") return "";
    const env = spawnEnv();
    if (globalThis.Bun && typeof globalThis.Bun.spawn === "function") {
      const opts = { stdin: "pipe", stdout: wait ? "pipe" : "ignore", stderr: "ignore" };
      if (env) opts.env = env;
      const p = globalThis.Bun.spawn(["brot", "hook", "opencode", event], opts);
      void Promise.resolve(p.stdin.write(input)).catch(() => {});
      void Promise.resolve(p.stdin.end()).catch(() => {});
      let stop;
      const timeout = new Promise((r) => {
        stop = makeDeadline((sig) => p.kill?.(sig), () => r(""));
      });
      const run = (async () => {
        try {
          if (!wait) { await p.exited; return ""; }
          const out = await readStreamBounded(p.stdout, MAX_STDOUT_BYTES);
          await p.exited;
          return out;
        } catch {
          return "";
        } finally {
          stop();
        }
      })();
      return await Promise.race([run, timeout]);
    }
    return await new Promise((resolve) => {
      let settled = false;
      const done = (v) => { if (!settled) { settled = true; resolve(v); } };
      const opts = { stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"] };
      if (env) opts.env = env;
      const p = spawn("brot", ["hook", "opencode", event], opts);
      const stop = makeDeadline((sig) => p.kill(sig), () => done(""));
      const chunks = [];
      let outBytes = 0;
      p.on("error", () => { stop(); done(""); });
      if (wait && p.stdout) {
        p.stdout.on("data", (d) => {
          if (outBytes >= MAX_STDOUT_BYTES) return;
          const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d), "utf8");
          const rem = MAX_STDOUT_BYTES - outBytes;
          chunks.push(buf.length <= rem ? buf : buf.subarray(0, rem));
          outBytes += Math.min(buf.length, rem);
        });
      }
      p.on("close", () => { stop(); done(wait ? Buffer.concat(chunks).toString("utf8") : ""); });
      if (p.stdin) {
        p.stdin.on("error", () => {});
        p.stdin.end(input);
      }
    });
  } catch {
    return ""; // brot missing or failed: never break the session (DG-01)
  }
}

export default {
  id: "brot",
  async setup(ctx) {
    const controller = new AbortController();
    const instanceId = randomUUID();
    let disposed = false;

    // Strictly instance-local host-forced state (no cross-instance dedup,
    // ownership tracking, or client-side `clearedFrom` inference).
    const pendingContext = new Map(); // sessionID -> Array<string>
    const sessionDirs = new Map(); // sessionID -> last known absolute directory
    const seenSessions = new Set(); // sessions started/forked in this instance
    const writeExistedBefore = new Map(); // statKey -> boolean pre-stat for write tool

    const send = (event, fields, wait) => brot(event, buildEnvelope(instanceId, event, fields), wait);
    const rememberDir = (sid, dir) => {
      const clean = absDir(dir);
      if (sid && clean) setBounded(sessionDirs, sid, clean, MAX_TRACKED_SESSIONS);
    };

    // Match Rust `crates/core/src/hook/opencode.rs` absolute directory precedence.
    function resolveDir(e) {
      const sid = str(e?.sessionID) || str(e?.data?.sessionID);
      return (
        absDir(e?.data?.location?.directory) ||
        absDir(e?.location?.directory) ||
        absDir(e?.directory) ||
        absDir(sid && sessionDirs.get(sid)) ||
        absDir(ctx?.location?.directory)
      );
    }

    function resolveWritePath(e, dir) {
      const raw = str(e?.input?.path);
      return !raw ? "" : path.isAbsolute(raw) ? raw : dir ? path.resolve(dir, raw) : "";
    }

    const writeKey = (e, full) => `${str(e?.sessionID) || ""}\0${callIdOf(e) || ""}\0${full}`;

    function appendContext(sid, text) {
      if (!sid || !text || disposed) return;
      const list = pendingContext.get(sid) || [];
      list.push(truncateUtf8(text, MAX_PENDING_BYTES));
      while (list.length > MAX_PENDING_ITEMS) list.shift();
      while (list.length > 1 && Buffer.byteLength(list.join("\n"), "utf8") > MAX_PENDING_BYTES) list.shift();
      setBounded(pendingContext, sid, list, MAX_PENDING_SESSIONS);
    }

    function keepContext(sid, out) {
      if (!sid || !out || disposed) return;
      for (const line of out.split("\n")) {
        if (!line.trim()) continue;
        try {
          const v = JSON.parse(line);
          if (v && typeof v.context === "string" && v.context) appendContext(sid, v.context);
        } catch {}
      }
    }

    async function resolveForkInfo(e) {
      const sid = str(e?.sessionID);
      let forkedFrom = str(e?.forkedFrom) || str(e?.parentID);
      let directory =
        absDir(e?.data?.location?.directory) || absDir(e?.location?.directory) || absDir(e?.directory) || undefined;
      const getter = ctx?.session && typeof ctx.session.get === "function" ? ctx.session.get : null;
      if (getter && sid) {
        try {
          const info = await getter.call(ctx.session, { sessionID: sid });
          if (!forkedFrom && info && typeof info === "object") {
            const parent =
              info.fork?.sessionID || info.fork_session_id || info.forkSessionID || info.forkedFrom ||
              info.parentID || info.data?.fork_session_id || info.data?.forkSessionID || info.data?.parentID;
            if (typeof parent === "string" && parent && parent !== sid) forkedFrom = parent;
          }
          if (!directory && info?.location) directory = absDir(info.location.directory) || undefined;
        } catch {}
      }
      directory = directory || absDir(sid && sessionDirs.get(sid)) || absDir(ctx?.location?.directory) || undefined;
      return { forkedFrom, directory };
    }

    // Headless `opencode run --standalone` omits the root session's `session.created`;
    // synthesize with `evidence.synthetic = true` so SQLite never infers `/clear`.
    async function startRoot(sid, dir) {
      if (!sid || disposed || seenSessions.has(sid)) return;
      addBounded(seenSessions, sid, MAX_TRACKED_SESSIONS);
      rememberDir(sid, dir);
      const out = await send("session-created", {
        session: sid,
        cwd: dir,
        evidence: { source: "startup", synthetic: true },
        harnessFields: { event_type: "tool.execute.after", synthetic_root: true },
      }, true);
      if (seenSessions.has(sid)) keepContext(sid, out);
    }

    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
          if (disposed) break;
          try {
            const type = ev?.type;
            const evDir = resolveDir(ev);
            if (type === "session.created") {
              const id = str(ev.data?.sessionID);
              if (!id) continue;
              const parentID = str(ev.data?.parentID);
              const agentType = str(ev.data?.agent);
              rememberDir(id, evDir);
              addBounded(seenSessions, id, MAX_TRACKED_SESSIONS);
              if (parentID) {
                void send("session-created", {
                  session: id,
                  cwd: evDir,
                  evidence: { is_subagent: true, parent_session: parentID, ...(agentType ? { agent_type: agentType } : {}) },
                  harnessFields: { event_type: "session.created" },
                }, false);
              } else {
                const out = await send("session-created", {
                  session: id,
                  cwd: evDir,
                  evidence: { source: "startup", synthetic: false },
                  harnessFields: { event_type: "session.created" },
                }, true);
                if (seenSessions.has(id)) keepContext(id, out);
              }
            } else if (type === "session.forked") {
              const id = str(ev.data?.sessionID);
              if (!id || seenSessions.has(id)) continue;
              addBounded(seenSessions, id, MAX_TRACKED_SESSIONS);
              rememberDir(id, evDir);
              const parentID = str(ev.forkedFrom) || str(ev.data?.parentID);
              const out = await send("session-forked", {
                session: id,
                cwd: evDir,
                evidence: { source: "fork", ...(parentID && parentID !== id ? { forked_from: parentID } : {}) },
                harnessFields: { event_type: "session.forked" },
              }, true);
              if (seenSessions.has(id)) keepContext(id, out);
            } else if (type === "session.deleted") {
              const id = str(ev.data?.sessionID) || str(ev.data?.info?.id);
              if (!id) continue;
              pendingContext.delete(id);
              sessionDirs.delete(id);
              seenSessions.delete(id);
              await send("session-deleted", {
                session: id,
                cwd: evDir,
                evidence: { reason: "deleted" },
                harnessFields: { event_type: "session.deleted" },
              }, false);
            } else if (type === "location.shutdown") {
              if (!evDir) continue; // Directory-scoped InstanceShutdown requires absolute cwd (fail closed).
              for (const [sid, dir] of sessionDirs) {
                if (dir === evDir) {
                  pendingContext.delete(sid);
                  sessionDirs.delete(sid);
                  seenSessions.delete(sid);
                }
              }
              await send("location-shutdown", {
                cwd: evDir,
                evidence: { scope: "directory", reason: "shutdown" },
                harnessFields: { event_type: "location.shutdown" },
              }, false);
            } else if (type === "session.compaction.ended") {
              const id = str(ev.data?.sessionID) || str(ev.sessionID);
              if (!id) continue;
              rememberDir(id, evDir);
              const reason = str(ev.data?.reason);
              keepContext(id, await send("post-compact", {
                session: id,
                cwd: evDir,
                evidence: {},
                harnessFields: { event_type: "session.compaction.ended", ...(reason ? { reason } : {}) },
              }, true));
            } else if (typeof type === "string" && type.startsWith("session.execution.") && type !== "session.execution.started") {
              const id = str(ev.data?.sessionID);
              if (!id) continue;
              const suffix = type.slice("session.execution.".length);
              const dataReason = str(ev.data?.reason);
              const isShutdown = suffix === "interrupted" && dataReason === "shutdown";
              const reason = isShutdown
                ? "shutdown"
                : dataReason && dataReason !== "shutdown"
                  ? dataReason
                  : suffix || undefined;
              void send("execution-ended", {
                session: id,
                cwd: evDir,
                evidence: { ...(reason ? { reason } : {}), ...(isShutdown ? { shutdown: true } : {}) },
                harnessFields: {
                  event_type: type,
                  ...(dataReason && dataReason !== reason ? { raw_reason: dataReason } : {}),
                },
              }, false);
            }
          } catch {}
        }
      } catch {}
    })();

    ctx.tool.hook("execute.before", async (e) => {
      if (!e || disposed) return;
      const directory = resolveDir(e);
      if (e.tool === "write") {
        const full = resolveWritePath(e, directory);
        if (full) {
          let existed;
          try { fs.lstatSync(full); existed = true; } catch (err) { if (err?.code === "ENOENT") existed = false; }
          if (typeof existed === "boolean") setBounded(writeExistedBefore, writeKey(e, full), existed, MAX_WRITE_STAT_KEYS);
        }
        return;
      }
      if (e.tool !== "shell") return;
      const session = str(e.sessionID);
      if (!session) return;
      rememberDir(session, directory);
      const command = str(e.input?.command);
      const workdir = str(e.input?.workdir);
      const parsed = parseJsonObject(await send("pre-tool", {
        session,
        callId: callIdOf(e),
        cwd: directory,
        evidence: { kind: "shell", ...(command ? { command } : {}), ...(workdir ? { cwd: workdir } : {}) },
        harnessFields: { tool: "shell" },
      }, true));
      if (!parsed) return;
      if (parsed.decision === "deny") throw new Error(str(parsed.reason) || "command blocked by pre-tool guard");
      if (parsed.decision === "warn") {
        const msg = str(parsed.context) || str(parsed.reason);
        if (msg) appendContext(session, msg);
      }
    });

    ctx.tool.hook("execute.after", async (e) => {
      if (!e || disposed) return;
      const session = str(e.sessionID);
      if (!session) return;
      const directory = resolveDir(e);
      await startRoot(session, directory);
      if (disposed || (e.tool !== "shell" && e.tool !== "write")) return;

      const completed = e.status === "completed";
      const status = str(e.status);
      let evidence;
      if (e.tool === "shell") {
        const command = str(e.input?.command);
        const workdir = str(e.input?.workdir);
        const exitCode = exitCodeOf(e);
        const output = shellOutputOf(e);
        evidence = {
          kind: "shell",
          ...(command ? { command } : {}),
          ...(workdir ? { cwd: workdir } : {}),
          ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          failed: !completed || exitCode !== 0,
          exit_known: !completed || exitCode !== undefined,
          ...(output ? { output } : {}),
        };
      } else {
        const rawPath = str(e.input?.path);
        const full = resolveWritePath(e, directory);
        let existedBefore = typeof e.existedBefore === "boolean" ? e.existedBefore : undefined;
        if (full) {
          const key = writeKey(e, full);
          if (writeExistedBefore.has(key)) {
            const statted = writeExistedBefore.get(key);
            writeExistedBefore.delete(key);
            if (existedBefore === undefined) existedBefore = statted;
          }
        }
        evidence = {
          kind: "file-write",
          ...(rawPath ? { path: rawPath } : {}),
          ...(typeof existedBefore === "boolean" ? { existed_before: existedBefore } : {}),
          failed: !completed,
        };
      }
      await send("tool-after", {
        session,
        callId: callIdOf(e),
        cwd: directory,
        evidence,
        harnessFields: { tool: e.tool, ...(status ? { status } : {}) },
      }, false);
    });

    ctx.session.hook("fork", async (e) => {
      const id = str(e?.sessionID);
      if (!id || disposed || seenSessions.has(id)) return;
      addBounded(seenSessions, id, MAX_TRACKED_SESSIONS);
      const { forkedFrom, directory } = await resolveForkInfo(e);
      if (disposed || !seenSessions.has(id)) return;
      rememberDir(id, directory);
      const out = await send("session-forked", {
        session: id,
        cwd: directory,
        evidence: { source: "fork", ...(forkedFrom && forkedFrom !== id ? { forked_from: forkedFrom } : {}) },
        harnessFields: { hook: "session.fork" },
      }, true);
      if (seenSessions.has(id)) keepContext(id, out);
    });

    ctx.session.hook("context", (e) => {
      const id = str(e?.sessionID) || str(e?.session?.id);
      const list = id && pendingContext.get(id);
      if (!list || list.length === 0 || !Array.isArray(e?.system)) return;
      e.system.push({ type: "text", text: list.join("\n") });
      pendingContext.delete(id);
    });

    return () => {
      if (disposed) return Promise.resolve();
      disposed = true;
      controller.abort();
      pendingContext.clear();
      sessionDirs.clear();
      writeExistedBefore.clear();
      seenSessions.clear();
      return send("location-shutdown", {
        evidence: { scope: "instance", reason: "shutdown" },
        harnessFields: { hook: "dispose" },
      }, false);
    };
  },
};
