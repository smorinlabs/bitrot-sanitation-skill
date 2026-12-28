// brot extension for Pi (@earendil-works/pi, "v": 2 hook envelope, zero dependencies).
// Install: symlink this file into ~/.pi/agent/extensions/brot.ts, or install
// the plugins/brot Pi package (`pi install <clone>/plugins/brot`).
//
// Emits structured `"v": 2` stdin JSON envelopes to `brot hook pi <event>`
// (closing stdin immediately), offloading multi-instance deduplication,
// `same-instance-clear` fallback lineage, and shutdown ownership to brot/SQLite.
// Missing brot, spawn failures, timeouts, and malformed stdout fail open; only
// an explicit pre-tool guard `"deny"` returns `{ block: true, reason }`.

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_PENDING_ITEMS = 4;
const MAX_PENDING_BYTES = 8192;
const MAX_PENDING_SESSIONS = 128;
const MAX_OUTPUT_CHARS = 65_536;
const HEAD_OUTPUT_CHARS = Math.floor((MAX_OUTPUT_CHARS - 1) / 2);
const TAIL_OUTPUT_CHARS = MAX_OUTPUT_CHARS - 1 - HEAD_OUTPUT_CHARS;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const MAX_STDOUT_BYTES = 16 * 1024;
const HEADER_READ_BYTES = 4096;
const HOOK_TIMEOUT_MS = 2000;
const KILL_GRACE_MS = 250;
const SHUTDOWN_TIMEOUT_MS = 850; // NF-01: keep total session-end work under 1 s
const SHUTDOWN_FLUSH_BUDGET_MS = 400;

interface PiSessionHeader {
  type?: string;
  id?: string;
  parentSession?: string;
}

interface PiSessionManager {
  getSessionId?: () => string | undefined;
  getSessionFile?: () => string | undefined;
  getHeader?: () => PiSessionHeader | null | undefined;
}

interface PiContext {
  cwd?: string;
  sessionManager?: PiSessionManager;
}

interface PiExtensionAPI {
  on: (event: string, handler: (event: any, ctx: PiContext) => any) => void;
}

export interface HookEnvelopeV2 {
  v: 2;
  session?: string;
  instance_id: string;
  call_id?: string;
  cwd?: string;
  pid?: number;
  event: string;
  evidence: Record<string, unknown>;
  harness_fields: Record<string, unknown>;
}

export type HookRunner = (
  event: string,
  payload: Record<string, unknown>,
  wait: boolean,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<string>;

const PLUGIN_ROOT = (() => {
  try {
    const selfPath = fileURLToPath(import.meta.url);
    let resolved = selfPath;
    try {
      resolved = realpathSync(selfPath);
    } catch {}
    return dirname(dirname(resolved));
  } catch {
    return undefined;
  }
})();

const str = (v: unknown): string | undefined =>
  typeof v === "string" && v.length > 0 ? v : undefined;

const absDir = (v: unknown): string | undefined =>
  typeof v === "string" && isAbsolute(v) ? v : undefined;

function hookEnv(): NodeJS.ProcessEnv {
  if (!PLUGIN_ROOT || process.env.PLUGIN_ROOT) return process.env;
  return { ...process.env, PLUGIN_ROOT };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, max: number): void {
  if (map.has(key)) map.delete(key);
  while (map.size >= max) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
  map.set(key, value);
}

function truncateUtf8(s: string, maxBytes: number): string {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return s;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function safePrefix(s: string, len: number): string {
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

function capOutput(text: string | undefined): string | undefined {
  if (!text) return undefined;
  if (text.length <= MAX_OUTPUT_CHARS) return text;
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

export function fitPayloadToByteLimit(
  payload: Record<string, unknown>,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): Record<string, unknown> {
  const initial = JSON.stringify(payload);
  if (Buffer.byteLength(initial, "utf8") <= maxBytes) return payload;
  const evidence = payload.evidence;
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) return payload;
  const ev = evidence as Record<string, unknown>;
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
    if (bytes <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const trimmed = safePrefix(rawOutput, lo);
  return trimmed
    ? { ...payload, evidence: { ...restEvidence, output: trimmed } }
    : { ...payload, evidence: restEvidence };
}

function buildEnvelope(
  instanceId: string,
  event: string,
  fields: {
    session?: string;
    callId?: string;
    cwd?: string;
    evidence?: Record<string, unknown>;
    harnessFields?: Record<string, unknown>;
  } = {},
): HookEnvelopeV2 {
  const env: HookEnvelopeV2 = {
    v: 2,
    instance_id: instanceId,
    event,
    evidence: fields.evidence ?? {},
    harness_fields: fields.harnessFields ?? {},
  };
  if (fields.session) env.session = fields.session;
  if (fields.callId) env.call_id = fields.callId;
  const cleanCwd = absDir(fields.cwd);
  if (cleanCwd) env.cwd = cleanCwd;
  if (Number.isInteger(process.pid) && process.pid > 0) env.pid = process.pid;
  return env;
}

function waitWithTimeout(promise: Promise<unknown>, ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    void promise.then(finish, finish);
  });
}

function makeDeadline(
  timeoutMs: number,
  killFn: (sig: NodeJS.Signals) => void,
  onExpire: () => void,
): () => void {
  let exited = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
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
  }, Math.max(1, timeoutMs));
  timer.unref?.();
  return () => {
    exited = true;
    clearTimeout(timer);
    if (killTimer !== undefined) clearTimeout(killTimer);
  };
}

function defaultRun(
  event: string,
  payload: Record<string, unknown>,
  wait: boolean,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = HOOK_TIMEOUT_MS,
): Promise<string> {
  let input: string;
  try {
    input = JSON.stringify(fitPayloadToByteLimit(payload));
  } catch {
    return Promise.resolve("");
  }
  try {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: string) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const p = spawn("brot", ["hook", "pi", event], {
        stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"],
        env,
      });
      const stop = makeDeadline(timeoutMs, (sig) => p.kill(sig), () => done(""));
      const chunks: Buffer[] = [];
      let outBytes = 0;
      p.on("error", () => {
        stop();
        done("");
      });
      if (wait && p.stdout) {
        p.stdout.on("data", (chunk: Buffer | string) => {
          if (outBytes >= MAX_STDOUT_BYTES) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), "utf8");
          const rem = MAX_STDOUT_BYTES - outBytes;
          chunks.push(buf.length <= rem ? buf : buf.subarray(0, rem));
          outBytes += Math.min(buf.length, rem);
        });
      }
      p.on("close", () => {
        stop();
        done(wait ? Buffer.concat(chunks).toString("utf8") : "");
      });
      if (p.stdin) {
        p.stdin.on("error", () => {});
        p.stdin.end(input);
      }
    });
  } catch {
    return Promise.resolve(""); // brot missing or failed: fail open (DG-01)
  }
}

function readSessionHeaderId(filePath: unknown): string | undefined {
  if (typeof filePath !== "string" || !filePath) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(HEADER_READ_BYTES);
    const n = readSync(fd, buf, 0, HEADER_READ_BYTES, 0);
    if (n <= 0) return undefined;
    const text = buf.toString("utf8", 0, n);
    const nl = text.indexOf("\n");
    const line = (nl === -1 ? text : text.slice(0, nl)).trim();
    if (!line) return undefined;
    const header = JSON.parse(line) as PiSessionHeader;
    if (header && header.type === "session" && typeof header.id === "string" && header.id) {
      return header.id;
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function mapStartSource(reason: string | undefined, hasForkedFrom: boolean): string {
  if (reason === "fork") return "fork";
  if (reason === "startup" || !reason) return hasForkedFrom ? "fork" : "startup";
  if (reason === "new") return "clear";
  if (reason === "resume" || reason === "reload") return "resume";
  return "unknown";
}

function extractBashOutput(event: any): string | undefined {
  const direct = str(event?.structuredContent?.output) || str(event?.output);
  if (direct) return capOutput(direct);
  if (!Array.isArray(event?.content)) return undefined;
  const texts: string[] = [];
  let total = 0;
  for (const block of event.content) {
    if (block?.type === "text" && typeof block.text === "string" && block.text) {
      texts.push(block.text);
      total += block.text.length;
    }
  }
  if (texts.length === 0) return undefined;
  if (total <= MAX_OUTPUT_CHARS) return capOutput(texts.join("\n"));
  let head = "";
  for (const t of texts) {
    if (head.length > HEAD_OUTPUT_CHARS) break;
    const piece = t.slice(0, HEAD_OUTPUT_CHARS + 1 - head.length);
    head = head ? `${head}\n${piece}` : piece;
  }
  let tail = "";
  for (let i = texts.length - 1; i >= 0; i -= 1) {
    if (tail.length > TAIL_OUTPUT_CHARS) break;
    const t = texts[i];
    const need = TAIL_OUTPUT_CHARS + 1 - tail.length;
    const piece = t.length > need ? t.slice(-need) : t;
    tail = tail ? `${piece}\n${tail}` : piece;
  }
  return capOutput(`${head}\n${tail}`);
}

function parseJsonObject(out: string): Record<string, unknown> | null {
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) {
        return v as Record<string, unknown>;
      }
    } catch {}
  }
  return null;
}

function sessionInfo(ctx: PiContext | undefined) {
  const sm = ctx?.sessionManager;
  const sessionId = typeof sm?.getSessionId === "function" ? str(sm.getSessionId()) : undefined;
  const sessionFile = typeof sm?.getSessionFile === "function" ? str(sm.getSessionFile()) : undefined;
  const header = typeof sm?.getHeader === "function" ? sm.getHeader() : undefined;
  const cwd = str(ctx?.cwd);
  return { sessionId, sessionFile, header, cwd };
}

export function createBrotExtension(runner: HookRunner = defaultRun) {
  return function brotExtension(pi: PiExtensionAPI) {
    const instanceId = randomUUID();
    const pendingContext = new Map<string, string[]>();
    const inFlight = new Set<Promise<unknown>>();
    let seenSession = false;

    const appendContext = (sessionId: string | undefined, text: string | undefined) => {
      if (!sessionId || !text) return;
      const list = pendingContext.get(sessionId) ?? [];
      list.push(truncateUtf8(text, MAX_PENDING_BYTES));
      while (list.length > MAX_PENDING_ITEMS) list.shift();
      while (list.length > 1 && Buffer.byteLength(list.join("\n"), "utf8") > MAX_PENDING_BYTES) {
        list.shift();
      }
      setBounded(pendingContext, sessionId, list, MAX_PENDING_SESSIONS);
    };

    const keepContext = (sessionId: string | undefined, out: string) => {
      const parsed = parseJsonObject(out);
      if (parsed && typeof parsed.context === "string" && parsed.context) {
        appendContext(sessionId, parsed.context);
      }
    };

    const runHook = (
      event: string,
      envelope: HookEnvelopeV2,
      wait: boolean,
      timeoutMs?: number,
    ): Promise<string> => {
      try {
        return runner(event, envelope as unknown as Record<string, unknown>, wait, hookEnv(), timeoutMs).catch(
          () => "",
        );
      } catch {
        return Promise.resolve("");
      }
    };

    const track = (promise: Promise<unknown>) => {
      inFlight.add(promise);
      void promise.finally(() => inFlight.delete(promise));
    };

    pi.on("session_start", async (event, ctx) => {
      const { sessionId, sessionFile, header, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      seenSession = true;
      const reason = str(event?.reason);
      let forkedFrom: string | undefined;
      let clearedFrom: string | undefined;
      if (reason === "fork" || ((reason === "startup" || !reason) && header?.parentSession)) {
        const candidate = readSessionHeaderId(header?.parentSession ?? event?.previousSessionFile);
        if (candidate && candidate !== sessionId) forkedFrom = candidate;
      } else if (reason === "new") {
        const candidate = readSessionHeaderId(event?.previousSessionFile);
        if (candidate && candidate !== sessionId) clearedFrom = candidate;
      }
      const cleanSessionFile = absDir(sessionFile);
      const envelope = buildEnvelope(instanceId, "session-start", {
        session: sessionId,
        cwd,
        evidence: {
          source: mapStartSource(reason, Boolean(forkedFrom)),
          ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
          ...(forkedFrom ? { forked_from: forkedFrom } : {}),
          ...(clearedFrom ? { cleared_from: clearedFrom } : {}),
        },
        harnessFields: {
          event_type: "session_start",
          ...(reason ? { reason } : {}),
        },
      });
      keepContext(sessionId, await runHook("session-start", envelope, true));
    });

    pi.on("session_shutdown", async (event, ctx) => {
      const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
      if (inFlight.size > 0) {
        const flushBudget = Math.min(SHUTDOWN_FLUSH_BUDGET_MS, Math.max(0, deadline - Date.now()));
        await waitWithTimeout(Promise.allSettled([...inFlight]), flushBudget);
      }
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      const reason = str(event?.reason);
      if (sessionId) {
        pendingContext.delete(sessionId);
      } else if (reason === "reload" || !seenSession) {
        return;
      } else {
        seenSession = false;
        pendingContext.clear();
      }
      const cleanSessionFile = absDir(sessionFile);
      const envelope = buildEnvelope(instanceId, "session-end", {
        session: sessionId,
        cwd,
        evidence: sessionId
          ? {
              ...(reason ? { reason } : {}),
              ...(reason === "reload" ? { keep_alive: true } : {}),
              ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
            }
          : {
              scope: "instance",
              reason: reason || "shutdown",
            },
        harnessFields: {
          event_type: "session_shutdown",
          ...(reason ? { reason } : {}),
        },
      });
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await waitWithTimeout(runHook("session-end", envelope, false, remaining), remaining);
      }
    });

    pi.on("session_compact", async (event, ctx) => {
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      seenSession = true;
      const reason = str(event?.reason);
      const cleanSessionFile = absDir(sessionFile);
      // Strip compactionEntry (carries large systemMessage/summary) to stay under MAX_PAYLOAD.
      const envelope = buildEnvelope(instanceId, "post-compact", {
        session: sessionId,
        cwd,
        evidence: {
          ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
        },
        harnessFields: {
          event_type: "session_compact",
          ...(reason ? { reason } : {}),
          ...(typeof event?.willRetry === "boolean" ? { will_retry: event.willRetry } : {}),
        },
      });
      keepContext(sessionId, await runHook("post-compact", envelope, true));
    });

    pi.on("tool_call", async (event, ctx) => {
      if (event?.toolName !== "bash") return;
      const command = str(event?.input?.command);
      if (!command) return;
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      seenSession = true;
      const callId = str(event?.toolCallId) || str(event?.call_id);
      const cleanSessionFile = absDir(sessionFile);
      const envelope = buildEnvelope(instanceId, "pre-tool", {
        session: sessionId,
        callId,
        cwd,
        evidence: {
          kind: "shell",
          command,
          ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
        },
        harnessFields: {
          event_type: "tool_call",
          tool: "bash",
        },
      });
      const parsed = parseJsonObject(await runHook("pre-tool", envelope, true));
      if (!parsed) return;
      if (parsed.decision === "deny") {
        const reason = str(parsed.reason) || "command blocked by brot pre-tool guard";
        return { block: true, reason };
      }
      if (parsed.decision === "warn") {
        const msg = str(parsed.context) || str(parsed.reason);
        if (msg) appendContext(sessionId, msg);
      }
    });

    pi.on("tool_result", (event, ctx) => {
      const toolName = event?.toolName;
      if (toolName !== "bash" && toolName !== "write") return;
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      seenSession = true;
      const callId = str(event?.toolCallId) || str(event?.call_id);
      const cleanSessionFile = absDir(sessionFile);

      let evidence: Record<string, unknown>;
      if (toolName === "bash") {
        const command = str(event?.input?.command);
        if (!command) return;
        const hasIsError = typeof event?.isError === "boolean";
        const rawExit = event?.structuredContent?.exit_code ?? event?.exitCode;
        const exitCode = Number.isSafeInteger(rawExit) ? rawExit : undefined;
        const failed =
          (hasIsError && event.isError) ||
          (exitCode !== undefined && exitCode !== 0) ||
          (!hasIsError && exitCode === undefined);
        const exitKnown = hasIsError || exitCode !== undefined;
        const output = extractBashOutput(event);
        evidence = {
          kind: "shell",
          command,
          ...(exitCode !== undefined ? { exit_code: exitCode } : {}),
          failed,
          exit_known: exitKnown,
          ...(output ? { output } : {}),
          ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
        };
      } else {
        const filePath = str(event?.input?.path);
        if (!filePath) return;
        // Strip input.content (full file body) to stay under MAX_PAYLOAD; Pi write
        // overwrites unconditionally without create/overwrite signal (D5: change="unknown").
        evidence = {
          kind: "file-write",
          path: filePath,
          change: "unknown",
          failed: event?.isError === true,
          ...(cleanSessionFile ? { transcript: cleanSessionFile } : {}),
        };
      }
      const envelope = fitPayloadToByteLimit(
        buildEnvelope(instanceId, "post-tool-use", {
          session: sessionId,
          callId,
          cwd,
          evidence,
          harnessFields: {
            event_type: "tool_result",
            tool: toolName,
          },
        }) as unknown as Record<string, unknown>,
      ) as unknown as HookEnvelopeV2;
      track(runHook("post-tool-use", envelope, false));
    });

    pi.on("context", (event, ctx) => {
      const { sessionId } = sessionInfo(ctx);
      if (!sessionId) return;
      const list = pendingContext.get(sessionId);
      if (!list || list.length === 0) return;
      pendingContext.delete(sessionId);
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      return {
        messages: [
          ...messages,
          {
            role: "custom",
            customType: "brot",
            content: list.join("\n"),
            display: false,
            timestamp: Date.now(),
          },
        ],
      };
    });
  };
}

export default createBrotExtension();
