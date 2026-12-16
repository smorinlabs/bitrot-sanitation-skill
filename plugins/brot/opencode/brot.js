// brot plugin for OpenCode (V2 server plugin, no dependencies).
// Install: copy or symlink this file into ~/.config/opencode/plugins/.
// Every handler forwards the object OpenCode gave it to
// `brot hook opencode <event>` on stdin. Missing brot, spawn failures, and
// malformed stdout fail open; only an explicit pre-tool guard `"deny"` throws
// into OpenCode to block a raw delete.

const startedRoots = new Set(); // sessions brot has seen start
const liveRoots = new Set(); // root sessions open in this server, newest last
const pendingContext = new Map(); // sessionID -> hook text not yet shown

// A new root session after /clear replaces the old one in the same window.
// OpenCode does not say which, so name it only when exactly one other root
// is live in this server: several windows sharing one server send nothing.
function clearedFrom(sessionID) {
  const others = [...liveRoots].filter((id) => id !== sessionID);
  liveRoots.add(sessionID);
  if (others.length !== 1) return undefined;
  liveRoots.delete(others[0]);
  return others[0];
}

async function brot(event, payload, wait) {
  const input = JSON.stringify(payload);
  try {
    if (globalThis.Bun && typeof globalThis.Bun.spawn === "function") {
      const p = globalThis.Bun.spawn(["brot", "hook", "opencode", event], {
        stdin: "pipe",
        stdout: wait ? "pipe" : "ignore",
        stderr: "ignore",
      });
      p.stdin.write(input);
      p.stdin.end();
      if (!wait) return "";
      const out = await new Response(p.stdout).text();
      await p.exited;
      return out;
    }
    const { spawn } = await import("node:child_process");
    return await new Promise((resolve) => {
      const p = spawn("brot", ["hook", "opencode", event], {
        stdio: ["pipe", wait ? "pipe" : "ignore", "ignore"],
      });
      let out = "";
      p.on("error", () => resolve(""));
      if (wait) p.stdout.on("data", (d) => (out += d));
      p.on("close", () => resolve(wait ? out : ""));
      p.stdin.on("error", () => {});
      p.stdin.end(input);
    });
  } catch {
    return ""; // brot missing or failed: never break the session (DG-01)
  }
}

function appendContext(sessionID, text) {
  if (!sessionID || !text) return;
  const prev = pendingContext.get(sessionID);
  pendingContext.set(sessionID, prev ? `${prev}\n${text}` : text);
}

function keepContext(sessionID, out) {
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v.context === "string" && v.context) appendContext(sessionID, v.context);
    } catch {}
  }
}

function parseDecision(out) {
  for (const line of out.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) return v;
    } catch {}
  }
  return null;
}

// OpenCode does not deliver a root session's own session.created to plugins,
// so the first sign of a root session starts it.
async function startRoot(sessionID) {
  if (!sessionID || startedRoots.has(sessionID)) return;
  startedRoots.add(sessionID);
  // Only a delivered session.created can be a /clear (P17 capture); a root
  // first seen through its tool events is counted as live, never linked.
  liveRoots.add(sessionID);
  keepContext(sessionID, await brot("session-created", { data: { sessionID } }, true));
}

export default {
  id: "brot",
  async setup(ctx) {
    const controller = new AbortController();

    void (async () => {
      try {
        for await (const ev of ctx.event.subscribe({ signal: controller.signal })) {
          const type = ev && ev.type;
          if (type === "session.created") {
            const id = ev.data && ev.data.sessionID;
            if (id) startedRoots.add(id);
            if (ev.data && ev.data.parentID) void brot("session-created", ev, false);
            else if (id) {
              const old = clearedFrom(id);
              keepContext(id, await brot("session-created", old ? { ...ev, clearedFrom: old } : ev, true));
            }
          } else if (type === "session.deleted") {
            if (ev.data && ev.data.sessionID) liveRoots.delete(ev.data.sessionID);
            void brot("session-deleted", ev, false);
          } else if (type === "session.compaction.ended") {
            const id = ev.data && ev.data.sessionID;
            if (id) keepContext(id, await brot("post-compact", ev, true));
            else void brot("post-compact", ev, false);
          } else if (typeof type === "string" && type.startsWith("session.execution.") && type !== "session.execution.started") {
            void brot("execution-ended", ev, false);
          }
        }
      } catch {}
    })();

    ctx.tool.hook("execute.before", async (e) => {
      if (!e || e.tool !== "shell") return;
      const directory = ctx.location && ctx.location.directory;
      const payload = directory && !e.directory ? { ...e, directory } : e;
      const out = await brot("pre-tool", payload, true);
      const parsed = parseDecision(out);
      if (!parsed) return;
      if (parsed.decision === "deny") {
        throw new Error(
          typeof parsed.reason === "string" && parsed.reason
            ? parsed.reason
            : "command blocked by pre-tool guard",
        );
      }
      if (parsed.decision === "warn") {
        const msg =
          (typeof parsed.context === "string" && parsed.context) ||
          (typeof parsed.reason === "string" && parsed.reason) ||
          "";
        if (msg && e.sessionID) appendContext(e.sessionID, msg);
      }
    });

    ctx.tool.hook("execute.after", async (e) => {
      if (!e) return;
      await startRoot(e.sessionID);
      const directory = ctx.location && ctx.location.directory;
      const payload = directory && !e.directory ? { ...e, directory } : e;
      void brot("tool-after", payload, false);
    });

    ctx.session.hook("fork", async (e) => {
      if (!e || !e.sessionID) return;
      startedRoots.add(e.sessionID);
      keepContext(e.sessionID, await brot("session-forked", { sessionID: e.sessionID }, true));
    });

    ctx.session.hook("context", (e) => {
      const id = e && (e.sessionID || (e.session && e.session.id));
      const text = id && pendingContext.get(id);
      if (!text || !Array.isArray(e.system)) return;
      e.system.push({ type: "text", text });
      pendingContext.delete(id);
    });

    return () => controller.abort();
  },
};
