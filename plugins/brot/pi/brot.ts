// brot extension for Pi (@earendil-works/pi, zero dependencies).
// Install: symlink this file into ~/.pi/agent/extensions/brot.ts, or install
// the plugins/brot Pi package (`pi install <clone>/plugins/brot`).
//
// Subscribes to Pi's in-process lifecycle events and pipes trimmed JSON
// payloads to `brot hook pi <event>` on stdin (closing stdin immediately).
// Missing brot, spawn failures, timeouts, and malformed stdout fail open; only
// an explicit pre-tool guard `"deny"` returns `{ block: true, reason }`.

import { spawn } from "node:child_process";
import { closeSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const MAX_OUTPUT_CHARS = 64 * 1024;
const MAX_PAYLOAD_BYTES = 1024 * 1024;
const HEADER_READ_BYTES = 4096;
const HOOK_TIMEOUT_MS = 2000;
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

export type HookRunner = (
  event: string,
  payload: Record<string, unknown>,
  wait: boolean,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
) => Promise<string>;

function resolvePluginRoot(): string | undefined {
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
}

const PLUGIN_ROOT = resolvePluginRoot();

function hookEnv(): NodeJS.ProcessEnv {
  if (!PLUGIN_ROOT || process.env.PLUGIN_ROOT) return process.env;
  return { ...process.env, PLUGIN_ROOT };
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

export function fitPayloadToByteLimit(
  payload: Record<string, unknown>,
  maxBytes: number = MAX_PAYLOAD_BYTES,
): Record<string, unknown> {
  const initial = JSON.stringify(payload);
  if (Buffer.byteLength(initial, "utf8") <= maxBytes) return payload;
  if (typeof payload.output !== "string" || payload.output.length === 0) return payload;

  const { output: rawOutput, ...rest } = payload;
  if (Buffer.byteLength(JSON.stringify({ ...rest, output: "" }), "utf8") > maxBytes) {
    return rest;
  }

  let lo = 0;
  let hi = rawOutput.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = safePrefix(rawOutput, mid);
    const bytes = Buffer.byteLength(JSON.stringify({ ...rest, output: candidate }), "utf8");
    if (bytes <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  const trimmed = safePrefix(rawOutput, lo);
  return trimmed ? { ...rest, output: trimmed } : rest;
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
    if (typeof timer.unref === "function") timer.unref();
    void promise.then(finish, finish);
  });
}

function defaultRun(
  event: string,
  payload: Record<string, unknown>,
  wait: boolean,
  env: NodeJS.ProcessEnv,
  timeoutMs: number = HOOK_TIMEOUT_MS,
): Promise<string> {
  const input = JSON.stringify(fitPayloadToByteLimit(payload));
  const effectiveTimeout = Math.max(1, timeoutMs);
  try {
    return new Promise((resolve) => {
      let settled = false;
      const done = (value: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const p = spawn("brot", ["hook", "pi", event], {
        stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"],
        env,
      });
      const timer = setTimeout(() => {
        try {
          p.kill();
        } catch {}
        done("");
      }, effectiveTimeout);
      if (typeof timer.unref === "function") timer.unref();

      let out = "";
      p.on("error", () => done(""));
      if (wait && p.stdout) {
        p.stdout.on("data", (chunk: Buffer | string) => {
          out += chunk.toString();
        });
      }
      p.on("close", () => done(wait ? out : ""));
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

function extractBashOutput(event: any): string | undefined {
  const structured = event?.structuredContent?.output;
  if (typeof structured === "string" && structured) {
    return structured.length > MAX_OUTPUT_CHARS
      ? structured.slice(0, MAX_OUTPUT_CHARS)
      : structured;
  }
  if (!Array.isArray(event?.content)) return undefined;
  const parts: string[] = [];
  let total = 0;
  for (const block of event.content) {
    if (block?.type !== "text" || typeof block.text !== "string" || !block.text) continue;
    const remaining = MAX_OUTPUT_CHARS - total;
    if (remaining <= 0) break;
    const slice = block.text.length > remaining ? block.text.slice(0, remaining) : block.text;
    parts.push(slice);
    total += slice.length;
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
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
  const sessionId = typeof sm?.getSessionId === "function" ? sm.getSessionId() : undefined;
  const sessionFile = typeof sm?.getSessionFile === "function" ? sm.getSessionFile() : undefined;
  const header = typeof sm?.getHeader === "function" ? sm.getHeader() : undefined;
  const cwd = typeof ctx?.cwd === "string" && ctx.cwd ? ctx.cwd : undefined;
  return { sessionId, sessionFile, header, cwd };
}

export function createBrotExtension(runner: HookRunner = defaultRun) {
  return function brotExtension(pi: PiExtensionAPI) {
    const pendingContext = new Map<string, string>();
    const inFlight = new Set<Promise<unknown>>();

    const appendContext = (sessionId: string | undefined, text: string | undefined) => {
      if (!sessionId || !text) return;
      const prev = pendingContext.get(sessionId);
      pendingContext.set(sessionId, prev ? `${prev}\n${text}` : text);
    };

    const keepContext = (sessionId: string | undefined, out: string) => {
      const parsed = parseJsonObject(out);
      if (parsed && typeof parsed.context === "string" && parsed.context) {
        appendContext(sessionId, parsed.context);
      }
    };

    const runHook = (
      event: string,
      payload: Record<string, unknown>,
      wait: boolean,
      timeoutMs?: number,
    ) => {
      try {
        return runner(event, payload, wait, hookEnv(), timeoutMs).catch(() => "");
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
      const reason = typeof event?.reason === "string" ? event.reason : undefined;
      let forkedFrom: string | undefined;
      let clearedFrom: string | undefined;
      if (reason === "fork" || ((reason === "startup" || !reason) && header?.parentSession)) {
        const candidate = readSessionHeaderId(header?.parentSession ?? event?.previousSessionFile);
        if (candidate && candidate !== sessionId) forkedFrom = candidate;
      } else if (reason === "new") {
        const candidate = readSessionHeaderId(event?.previousSessionFile);
        if (candidate && candidate !== sessionId) clearedFrom = candidate;
      }
      const payload: Record<string, unknown> = {
        type: "session_start",
        sessionId,
        ...(reason ? { reason } : {}),
        ...(cwd ? { cwd } : {}),
        ...(sessionFile ? { sessionFile } : {}),
        ...(forkedFrom ? { forkedFrom } : {}),
        ...(clearedFrom ? { clearedFrom } : {}),
      };
      keepContext(sessionId, await runHook("session-start", payload, true));
    });

    pi.on("session_shutdown", async (event, ctx) => {
      const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS;
      if (inFlight.size > 0) {
        const flushBudget = Math.min(SHUTDOWN_FLUSH_BUDGET_MS, Math.max(0, deadline - Date.now()));
        await waitWithTimeout(Promise.allSettled([...inFlight]), flushBudget);
      }
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      pendingContext.delete(sessionId);
      const reason = typeof event?.reason === "string" ? event.reason : undefined;
      const payload: Record<string, unknown> = {
        type: "session_shutdown",
        sessionId,
        ...(reason ? { reason } : {}),
        ...(cwd ? { cwd } : {}),
        ...(sessionFile ? { sessionFile } : {}),
      };
      const remaining = deadline - Date.now();
      if (remaining > 0) {
        await waitWithTimeout(runHook("session-end", payload, true, remaining), remaining);
      }
    });

    pi.on("session_compact", async (event, ctx) => {
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      const reason = typeof event?.reason === "string" ? event.reason : undefined;
      // Strip compactionEntry (carries large systemMessage/summary) to stay under MAX_PAYLOAD.
      const payload: Record<string, unknown> = {
        type: "session_compact",
        sessionId,
        ...(reason ? { reason } : {}),
        ...(typeof event?.willRetry === "boolean" ? { willRetry: event.willRetry } : {}),
        ...(cwd ? { cwd } : {}),
        ...(sessionFile ? { sessionFile } : {}),
      };
      keepContext(sessionId, await runHook("post-compact", payload, true));
    });

    pi.on("tool_call", async (event, ctx) => {
      if (event?.toolName !== "bash") return;
      const command = event?.input?.command;
      if (typeof command !== "string" || !command) return;
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;
      const payload: Record<string, unknown> = {
        type: "tool_call",
        sessionId,
        toolName: "bash",
        ...(typeof event?.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
        input: { command },
        ...(cwd ? { cwd } : {}),
        ...(sessionFile ? { sessionFile } : {}),
      };
      const parsed = parseJsonObject(await runHook("pre-tool", payload, true));
      if (!parsed) return;
      if (parsed.decision === "deny") {
        const reason =
          typeof parsed.reason === "string" && parsed.reason
            ? parsed.reason
            : "command blocked by brot pre-tool guard";
        return { block: true, reason };
      }
      if (parsed.decision === "warn") {
        const msg =
          (typeof parsed.context === "string" && parsed.context) ||
          (typeof parsed.reason === "string" && parsed.reason) ||
          "";
        if (msg) appendContext(sessionId, msg);
      }
    });

    pi.on("tool_result", (event, ctx) => {
      const toolName = event?.toolName;
      if (toolName !== "bash" && toolName !== "write") return;
      const { sessionId, sessionFile, cwd } = sessionInfo(ctx);
      if (!sessionId) return;

      let payload: Record<string, unknown>;
      if (toolName === "bash") {
        const command = event?.input?.command;
        if (typeof command !== "string" || !command) return;
        const exitCode = event?.structuredContent?.exit_code;
        const output = extractBashOutput(event);
        payload = {
          type: "tool_result",
          sessionId,
          toolName: "bash",
          ...(typeof event?.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
          input: { command },
          isError: Boolean(event?.isError),
          ...(typeof exitCode === "number" ? { exitCode } : {}),
          ...(output ? { output } : {}),
          ...(cwd ? { cwd } : {}),
          ...(sessionFile ? { sessionFile } : {}),
        };
      } else {
        const path = event?.input?.path;
        if (typeof path !== "string" || !path) return;
        // Strip input.content (full file body) to stay under MAX_PAYLOAD.
        payload = {
          type: "tool_result",
          sessionId,
          toolName: "write",
          ...(typeof event?.toolCallId === "string" ? { toolCallId: event.toolCallId } : {}),
          input: { path },
          isError: Boolean(event?.isError),
          ...(cwd ? { cwd } : {}),
          ...(sessionFile ? { sessionFile } : {}),
        };
      }
      track(runHook("post-tool-use", fitPayloadToByteLimit(payload), false));
    });

    pi.on("context", (event, ctx) => {
      const { sessionId } = sessionInfo(ctx);
      if (!sessionId) return;
      const text = pendingContext.get(sessionId);
      if (!text) return;
      pendingContext.delete(sessionId);
      const messages = Array.isArray(event?.messages) ? event.messages : [];
      return {
        messages: [
          ...messages,
          {
            role: "custom",
            customType: "brot",
            content: text,
            display: false,
            timestamp: Date.now(),
          },
        ],
      };
    });
  };
}

export default createBrotExtension();
