#!/usr/bin/env node
// Live T3 Code Preview pane server for Antigravity native `/swarm` sessions.
// Serves the authentic Antigravity / opencode-swarm `swarm_board` UI
// (Overview + Narrator + Board + Channels + Members + Graph/Hive + Replay + GIF Export + Raw)
// directly from <appData>/brain/<conv>/.system_generated/swarm/ and member transcripts.
// Zero external dependencies; binds strictly to 127.0.0.1.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ALL,
  MAIN,
  activeAt,
  channelMentions,
  channelOf,
  channelRegistry,
  channelsAt,
  controlOf,
  currentChannels,
  effectiveChannels,
  memberView,
  mentionsOf,
  visibleUnread,
} from "./channels.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ASSETS_DIR = path.resolve(__dirname, "..", "assets", "swarm_board");

const STATIC_MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const FRAME_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const ID_RE = /^[0-9a-z_-]{4,}$/i;
const NARRATOR_RE = /^narrator(?:-(\d+))?$/;
const ROLE_WORKER_RE = /^(?:narrator|monitor)(?:-\d+)?$/;
const QUOTA_RE = /RESOURCE_EXHAUSTED|quota|\b429\b|exhausted your capacity|rate.?limit/i;
const SHOT_RE = /^\s*(?:[-*]\s*)?screenshot:\s*`?(\/[^\s`|]+\.(?:png|jpe?g|webp|gif))`?\s*(?:\|\s*(.+?))?\s*$/gim;

const VIEW_MAX_BYTES = 64 * 1024;
const RAW_TAIL_BYTES = 64 * 1024;
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_POSTED_FRAMES = 24;
const STUCK_MS = 10 * 60 * 1000;
const STEP_ERROR_SETTLE_MS = 60 * 1000;
const DEFAULT_URL_HOSTS = ["docs.google.com"];
const VIEW_LISTS = ["attention", "workstreams", "milestones", "risks"];
const MAX_FILE_ACTIONS = 64;

const BOARD_ACTIVITY = {
  swarm_wait: "Waiting for posts",
  read_board: "Reading the board",
  post_message: "Posting to the board",
};

const fileCache = new Map();
const transcriptCache = new Map();
const viewJsonCache = new Map();

function roleOf(name, m) {
  const r = typeof m?.role === "string" ? m.role : "";
  if (r && r !== "worker") return r;
  const match = /^(narrator|monitor)(?:-\d+)?$/.exec(String(name ?? ""));
  return match ? match[1] : r;
}

function isRoleWorker(name, m) {
  const r = roleOf(name, m);
  return Boolean((r && r !== "worker" && r !== "coordinator") || ROLE_WORKER_RE.test(String(name ?? "")));
}

function statOf(filePath) {
  try {
    const s = fs.statSync(filePath);
    return { mtime: s.mtimeMs, size: s.size, isFile: s.isFile() };
  } catch {
    return { mtime: 0, size: -1, isFile: false };
  }
}

function readCached(filePath, maxBytes = Infinity) {
  const s = statOf(filePath);
  if (s.size < 0 || !s.isFile) return { text: null, mtime: 0, size: -1, tooLarge: false };
  if (s.size > maxBytes) return { text: null, mtime: s.mtime, size: s.size, tooLarge: true };
  const key = `${s.mtime}:${s.size}`;
  const hit = fileCache.get(filePath);
  if (hit && hit.key === key) return { text: hit.text, mtime: s.mtime, size: s.size, tooLarge: false };
  try {
    const text = fs.readFileSync(filePath, "utf8");
    if (fileCache.size > 400) fileCache.clear();
    fileCache.set(filePath, { key, text });
    return { text, mtime: s.mtime, size: s.size, tooLarge: false };
  } catch {
    return { text: null, mtime: 0, size: -1, tooLarge: false };
  }
}

function readTail(text, maxBytes) {
  if (!text) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const cut = text.slice(text.length - maxBytes);
  const nl = cut.indexOf("\n");
  return nl >= 0 ? cut.slice(nl + 1) : cut;
}

function parseRoster(text) {
  try {
    const r = JSON.parse(text);
    if (!r || typeof r !== "object") return null;
    return {
      title: typeof r.title === "string" ? r.title : "",
      members: r.members && typeof r.members === "object" ? r.members : {},
    };
  } catch {
    return null;
  }
}

function parseBoard(text) {
  const out = [];
  for (const line of String(text || "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const m = JSON.parse(line);
      if (m && typeof m === "object") out.push(m);
    } catch {
      // Skip partial trailing line while writer flushes.
    }
  }
  return out;
}

function unquote(v) {
  if (typeof v !== "string") return v == null ? "" : String(v);
  const s = v.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      return String(JSON.parse(s));
    } catch {
      return s.slice(1, -1);
    }
  }
  return s;
}

function oneLine(s, maxLen = 96) {
  const out = String(s || "")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
  return out.length > maxLen ? `${out.slice(0, maxLen - 1).trimEnd()}…` : out;
}

function describeToolCall(tc) {
  const name = tc?.name || "";
  if (!name) return "";
  if (BOARD_ACTIVITY[name]) return BOARD_ACTIVITY[name];
  const args = tc.args && typeof tc.args === "object" ? tc.args : {};
  const summary = unquote(args.toolSummary) || unquote(args.toolAction);
  if (summary) return oneLine(summary);
  const p = unquote(args.Path || args.AbsolutePath || args.TargetFile);
  if (p) {
    const verb = { read_file: "Read", write_file: "Write", edit_file: "Edit" }[name];
    if (verb) return `${verb} ${path.basename(p)}`;
  }
  if (name === "code_search" && args.Query) return oneLine(`Search ${unquote(args.Query)}`);
  if (name === "swarm" && args.action) return oneLine(`swarm ${unquote(args.action)} ${unquote(args.name)}`);
  return name;
}

function thinkingHeading(thinking) {
  if (typeof thinking !== "string") return "";
  const hs = [...thinking.matchAll(/(?:^|\n)\s*\*\*([^*\n]{3,96})\*\*\s*(?=\n|$)/g)];
  return hs.length ? oneLine(hs[hs.length - 1][1]) : "";
}

function turnEnded(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return false;
    }
    if (!step || typeof step !== "object") return false;
    if (step.type === "GENERIC") {
      results.unshift(step);
      continue;
    }
    if (step.type !== "PLANNER_RESPONSE") return false;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const wait = calls.findIndex((c) => c?.name === "swarm_wait");
    return wait >= 0 && results.length >= calls.length && results[wait].status === "DONE";
  }
  return false;
}

function finalReply(lines) {
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      return null;
    }
    if (!step || typeof step !== "object") return null;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    return step.type === "PLANNER_RESPONSE" && calls.length === 0 ? String(step.content || "") : null;
  }
  return null;
}

function replyQuestion(text) {
  const plain = String(text || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/`([^`\n]*)`/g, (_, s) => s.replace(/\?/g, ""))
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/"[^"\n]*"|“[^”\n]*”/g, " ")
    .replace(/\*\*|__/g, "");
  const qs = plain
    .split(/\n+|(?<=[.!?])\s+/)
    .map((x) => x.replace(/^[\s>*-]+/, "").trim())
    .filter((x) => /\?$/.test(x) && x.length > 3);
  return qs.length ? oneLine(qs[qs.length - 1], 200) : "";
}

function summarizeTranscript(brainRoot, conv) {
  if (!brainRoot || !conv || !ID_RE.test(conv)) return { key: "-", summary: null };
  const p = path.join(brainRoot, conv, ".system_generated", "logs", "transcript.jsonl");
  const s = statOf(p);
  if (s.size < 0 || !s.isFile) return { key: "-", summary: null };
  const key = `${s.mtime}:${s.size}`;
  const hit = transcriptCache.get(p);
  if (hit && hit.key === key) return hit;

  let text;
  try {
    text = fs.readFileSync(p, "utf8");
  } catch {
    return { key: "-", summary: null };
  }
  const lines = text.split("\n").filter((l) => l.trim());
  let steps = lines.length;
  let activity = "";
  let activityKind = "";
  let last = null;

  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try {
      step = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (!step || typeof step !== "object") continue;
    if (i === lines.length - 1 && Number.isFinite(step.step_index)) {
      steps = Math.max(steps, step.step_index + 1);
    }
    if (!last) {
      last = {
        type: String(step.type || ""),
        status: String(step.status || ""),
        error: typeof step.error === "string" ? oneLine(step.error, 240) : "",
      };
    }
    if (step.type === "USER_INPUT") break;
    if (step.type !== "PLANNER_RESPONSE") continue;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.some((tc) => tc?.name === "swarm_wait")) break;
    const labeled = calls.filter((tc) => describeToolCall(tc)).pop();
    const label = labeled ? describeToolCall(labeled) : "";
    const heading = thinkingHeading(step.thinking);
    if (label) {
      activity = label;
      activityKind = "tool";
    } else if (heading) {
      activity = heading;
      activityKind = "thinking";
    } else {
      continue;
    }
    break;
  }

  const idle = turnEnded(lines);
  const reply = finalReply(lines);
  const replied = reply !== null;
  const replyAsk = replied ? replyQuestion(reply) : "";
  const entry = {
    key,
    summary: { steps, activity, activityKind, last, idle, replied, replyAsk, mtime: s.mtime },
  };
  if (transcriptCache.size > 400) transcriptCache.clear();
  transcriptCache.set(p, entry);
  return entry;
}

function statusOf(m, tr) {
  if (m.killed) return "killed";
  if (typeof tr?.idle === "boolean") return tr.idle ? "waiting" : "working";
  if (m.wake_mode === "mentions" || m.wake_mode === "anything") return "waiting";
  return "working";
}

function boardTimeMs(t) {
  const ms = t ? Date.parse(String(t).replace(" ", "T")) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function narratorRank(name, m) {
  if (roleOf(name, m) !== "narrator") return -1;
  const match = NARRATOR_RE.exec(name) || /-(\d+)$/.exec(name);
  return match?.[1] ? Number(match[1]) : 1;
}

function pickNarrator(roster) {
  let live = null;
  let dead = null;
  for (const [name, m] of Object.entries(roster.members)) {
    if (!m || typeof m !== "object") continue;
    const rank = narratorRank(name, m);
    if (rank < 0) continue;
    if (m.killed) {
      if (!dead || rank > dead.rank) dead = { name, rank };
    } else if (!live || rank > live.rank) {
      live = { name, rank };
    }
  }
  return (live || dead)?.name || null;
}

function stepFailure(tr, now) {
  const last = tr?.last;
  if (!last) return null;
  const modelError = last.type === "ERROR_MESSAGE";
  const settledToolError = last.status === "ERROR" && now - (tr.mtime || 0) >= STEP_ERROR_SETTLE_MS;
  if (!modelError && !settledToolError) return null;
  const text = last.error || (modelError ? "model error" : "step failed");
  return { kind: QUOTA_RE.test(text) ? "quota" : "error", text };
}

function systemAttention(members, now) {
  const out = [];
  for (const m of members) {
    if (m.killed || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      out.push({
        id: `sys-${m.name}-${m.failure.kind}`,
        kind: m.failure.kind,
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: last step failed (${m.failure.kind === "quota" ? "quota" : "error"})`,
        detail: m.failure.text,
      });
    } else if (m.status === "working" && m.transcriptMtime && now - m.transcriptMtime > STUCK_MS) {
      out.push({
        id: `sys-${m.name}-stuck`,
        kind: "stuck",
        member: m.name,
        conversation_id: m.conversation_id,
        text: `${m.name}: no progress, and not waiting on the board`,
        detail: "",
        since: m.transcriptMtime,
      });
    }
  }
  return out;
}

function narratorStateOf(m) {
  if (!m) return "absent";
  if (m.killed) return "killed";
  if (m.failure) return "paused";
  return m.status === "waiting" ? "waiting" : "working";
}

function parseViewJson(id, f) {
  if (f.size < 0) {
    viewJsonCache.delete(id);
    return { json: null, mtime: 0, error: "" };
  }
  const key = `${f.mtime}:${f.size}`;
  let c = viewJsonCache.get(id);
  if (!c || c.key !== key) {
    let parsed = null;
    let error = "";
    if (f.tooLarge) {
      error = "too_large";
    } else {
      try {
        const v = JSON.parse(f.text ?? "");
        if (v && typeof v === "object" && !Array.isArray(v)) parsed = v;
        else error = "invalid";
      } catch {
        error = "invalid";
      }
    }
    c = { key, error, good: parsed ? { json: parsed, mtime: f.mtime } : c?.good || null };
    viewJsonCache.set(id, c);
  }
  return { json: c.good?.json || null, mtime: c.good?.mtime || 0, error: c.error };
}

function readView(brainRoot, id, dir, narrator) {
  let vdir = dir;
  let source = "swarm";
  let jf = readCached(path.join(dir, "view.json"), VIEW_MAX_BYTES);
  const conv = narrator?.conversation_id;
  if (jf.size < 0 && typeof conv === "string" && ID_RE.test(conv)) {
    const alt = path.join(brainRoot, conv, "swarm_view");
    const altJson = readCached(path.join(alt, "view.json"), VIEW_MAX_BYTES);
    if (altJson.size >= 0) {
      vdir = alt;
      source = "narrator";
      jf = altJson;
    }
  }
  const hf = readCached(path.join(vdir, "view.html"), VIEW_MAX_BYTES);
  const { json, mtime, error } = parseViewJson(id, jf);
  let htmlError = "";
  if (hf.tooLarge) htmlError = "too_large";
  else if (hf.size >= 0 && !hf.text?.trim()) htmlError = "empty";
  return {
    etag: `${vdir}|${jf.mtime}:${jf.size}|${hf.mtime}:${hf.size}`,
    view: {
      exists: jf.size >= 0 || hf.size >= 0,
      dir: vdir,
      source,
      json,
      jsonMtime: mtime,
      jsonError: error,
      html: htmlError ? null : hf.text,
      htmlKey: hf.size < 0 ? "" : `${vdir}|${hf.mtime}:${hf.size}`,
      htmlMtime: hf.size < 0 ? 0 : hf.mtime,
      htmlError,
    },
    rawJson: jf.text || "",
  };
}

function canonicalFile(target, rootWithSep) {
  if (!target || target.length > 4096 || !path.isAbsolute(target)) return null;
  if (/[%\0\\]/.test(target)) return null;
  if (target.split("/").some((seg) => seg === "." || seg === "..")) return null;
  try {
    const real = fs.realpathSync(target);
    return real.startsWith(rootWithSep) && fs.statSync(real).isFile() ? real : null;
  } catch {
    return null;
  }
}

function allowedFilesOf(brainRoot, json) {
  const out = {};
  if (!json) return out;
  let realRoot;
  try {
    realRoot = fs.realpathSync(brainRoot);
  } catch {
    return out;
  }
  const rootWithSep = realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep;
  let seen = 0;
  for (const list of VIEW_LISTS) {
    if (!Array.isArray(json[list])) continue;
    for (const item of json[list]) {
      if (!Array.isArray(item?.actions)) continue;
      for (const a of item.actions) {
        if (a?.type !== "file" || typeof a.target !== "string" || Object.hasOwn(out, a.target)) continue;
        if (++seen > MAX_FILE_ACTIONS) return out;
        const real = canonicalFile(a.target, rootWithSep);
        if (real) out[a.target] = pathToFileURL(real).href;
      }
    }
  }
  return out;
}

function postedFrames(roster, msgs) {
  const out = new Map();
  for (const m of msgs) {
    const who = roster.members?.[m.agent];
    if (!who || who.role === "coordinator" || isRoleWorker(m.agent, who)) continue;
    for (const g of String(m.text ?? "").matchAll(SHOT_RE)) {
      out.delete(g[1]);
      out.set(g[1], { path: g[1], seq: Number(m.seq) || 0, caption: String(g[2] || "").slice(0, 80) });
    }
  }
  return [...out.values()].slice(-MAX_POSTED_FRAMES);
}

function channelAddressees(roster, names, msgs, channels) {
  if (!channels.length || !msgs.some((m) => String(m.text ?? "").includes("@#"))) return null;
  const active = activeAt(channels, msgs);
  const sets = new Map(
    names.map((n) => {
      const m = roster.members[n];
      const role = typeof m.role === "string" ? m.role : "";
      const current = currentChannels(n, Array.isArray(m.channels) ? m.channels : null, msgs);
      return [n, channelsAt(n, current, msgs).map((set) => effectiveChannels(role, set, n))];
    }),
  );
  return (i, text) => {
    const chans = channelMentions(text).filter((c) => c !== MAIN && active[i]?.(c));
    if (!chans.length) return null;
    const members = names.filter((n) => {
      const set = sets.get(n)[i];
      return set.includes(ALL) || chans.some((c) => set.includes(c));
    });
    return { channels: chans, members };
  };
}

function memberNamed(roster, conv) {
  return Object.entries(roster?.members || {}).find(([, m]) => m?.conversation_id === conv)?.[0] || null;
}

export function resolveBrainSwarm(brainDir) {
  const absBrain = path.resolve(brainDir);
  const convId = path.basename(absBrain);
  const parent = path.dirname(absBrain);
  const brainRoot = path.basename(parent) === "brain" ? parent : parent;
  const appData = path.basename(parent) === "brain" ? path.dirname(parent) : parent;

  const ownSwarmDir = path.join(absBrain, ".system_generated", "swarm");
  if (fs.existsSync(path.join(ownSwarmDir, "members.json"))) {
    const roster = parseRoster(readCached(path.join(ownSwarmDir, "members.json")).text || "");
    return {
      appData,
      brainRoot,
      conversationId: convId,
      swarm: convId,
      swarmDir: ownSwarmDir,
      member: memberNamed(roster, convId),
    };
  }

  // If this brainDir belongs to a worker, scan sibling brain dirs for the roster listing convId.
  try {
    for (const id of fs.readdirSync(brainRoot)) {
      const candidate = path.join(brainRoot, id, ".system_generated", "swarm");
      const mf = path.join(candidate, "members.json");
      if (!fs.existsSync(mf)) continue;
      const roster = parseRoster(readCached(mf).text || "");
      const member = memberNamed(roster, convId);
      if (member) {
        return { appData, brainRoot, conversationId: convId, swarm: id, swarmDir: candidate, member };
      }
    }
  } catch {
    // Brain root not scannable; wait for own swarm dir to appear.
  }

  return { appData, brainRoot, conversationId: convId, swarm: null, swarmDir: ownSwarmDir, member: null };
}

export function readAgySwarmSnapshot(brainDir) {
  const resolved = resolveBrainSwarm(brainDir);
  if (!resolved.swarm) {
    return { conversationId: resolved.conversationId, swarm: null, member: null };
  }

  const { appData, brainRoot, conversationId, swarm: id, swarmDir: dir, member } = resolved;
  const membersFile = readCached(path.join(dir, "members.json"));
  const boardFile = readCached(path.join(dir, "board.jsonl"));
  const roster = parseRoster(membersFile.text || "") || { title: "", members: {} };
  const msgs = parseBoard(boardFile.text);

  const title = roster.title || `Swarm (${id.slice(0, 8)})`;
  const head = msgs.length ? Number(msgs[msgs.length - 1].seq) || msgs.length : 0;
  const names = Object.keys(roster.members).filter((n) => roster.members[n] && typeof roster.members[n] === "object");

  const transcripts = new Map(
    names.map((n) => [n, summarizeTranscript(brainRoot, roster.members[n].conversation_id)]),
  );
  const trKeys = names.map((n) => `${n}:${transcripts.get(n).key}`).join(",");
  const narratorName = pickNarrator(roster);
  const vf = readView(brainRoot, id, dir, narratorName ? roster.members[narratorName] : null);
  const posted = postedFrames(roster, msgs);
  const pf = readCached(path.join(dir, "plan.json"), VIEW_MAX_BYTES);
  let plan = null;
  if (pf.size >= 0 && !pf.tooLarge) {
    try {
      const v = JSON.parse(pf.text ?? "");
      if (v && typeof v === "object" && !Array.isArray(v)) plan = v;
    } catch {
      // Ignore torn/invalid plan.json.
    }
  }

  const allowedFiles = allowedFilesOf(brainRoot, vf.view.json);
  const now = Date.now();
  const failures = new Map(names.map((n) => [n, stepFailure(transcripts.get(n).summary, now)]));
  const stuckKeys = names
    .map((n) => {
      const f = failures.get(n);
      const mt = transcripts.get(n).summary?.mtime || 0;
      return `${f ? f.kind : ""}${mt && now - mt > STUCK_MS ? "s" : ""}`;
    })
    .join(",");

  const sourceKey = `${membersFile.mtime}:${membersFile.size}|${boardFile.mtime}:${boardFile.size}`;
  const etag = `${id}|${member || ""}|${sourceKey}|${title}|${trKeys}|${vf.etag}|${pf.mtime}:${pf.size}|${Object.keys(allowedFiles).join("\0")}|${stuckKeys}`;

  const posts = new Map();
  const edges = new Map();
  const channels = channelRegistry(msgs);
  const byChannel = channelAddressees(roster, names, msgs, channels);

  const messages = msgs.map((m, i) => {
    const seq = Number(m.seq) || 0;
    const agent = String(m.agent ?? "");
    const text = String(m.text ?? "");
    const time = m.time || "";
    const ts = boardTimeMs(time);
    const channel = channelOf(m);
    const control = controlOf(m);
    const chanFields = { ...(channel !== MAIN ? { channel } : {}), ...(control ? { control } : {}) };
    if (control) return { seq, agent, text, time, ts, mentions: [], all: false, ...chanFields };

    const { mentions, all } = mentionsOf(text, names);
    const ch = byChannel ? byChannel(i, text) : null;
    const viaChannel = ch ? ch.members.filter((n) => n !== agent && !mentions.includes(n)) : [];
    const chanMentionFields = ch?.channels.length ? { channel_mentions: ch.channels, via_channel: viaChannel } : {};

    const p = posts.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: "", lastPostTs: null };
    posts.set(agent, { posts: p.posts + 1, lastPostSeq: seq, lastPostTime: time, lastPostTs: ts });

    if (!isRoleWorker(agent, roster.members[agent])) {
      const direct = new Set([...mentions, ...viaChannel]);
      const targets = new Set(all ? names : mentions);
      for (const n of direct) targets.add(n);
      targets.delete(agent);
      for (const to of targets) {
        if (isRoleWorker(to, roster.members[to])) continue;
        const key = `${agent}\0${to}`;
        const e = edges.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0 };
        e.count++;
        if (direct.has(to)) e.direct++;
        else e.viaAll++;
        edges.set(key, e);
      }
    }
    return { seq, agent, text, time, ts, mentions, all, ...chanFields, ...chanMentionFields };
  });

  const members = names.map((name) => {
    const m = roster.members[name];
    const last = Number(m.last_read_seq) || 0;
    const tr = transcripts.get(name).summary;
    const role = roleOf(name, m);
    let unread = Math.max(0, head - last);
    let chanFields = {};
    if (channels.length) {
      const storedRole = typeof m.role === "string" ? m.role : "";
      const current = currentChannels(name, Array.isArray(m.channels) ? m.channels : null, msgs);
      unread = visibleUnread(name, storedRole, current, msgs, last, channels);
      chanFields = { channels: effectiveChannels(storedRole, current, name).filter((c) => typeof c === "string") };
    }
    return {
      name,
      conversation_id: m.conversation_id || "",
      model: m.model || "",
      role,
      wake_mode: m.wake_mode || "",
      status: statusOf(m, tr),
      wait_since: Number(m.wait_since) || 0,
      last_read_seq: last,
      unread,
      last_nudged_seq: Number(m.last_nudged_seq) || 0,
      last_park_blocked_seq: Number(m.last_park_blocked_seq) || 0,
      killed: !!m.killed,
      steps: tr?.steps || 0,
      activity: tr?.activity || "",
      activityKind: tr?.activityKind || "",
      replied: !!tr?.replied,
      replyAsk: tr?.replyAsk || "",
      narrator: narratorRank(name, m) >= 0,
      roleWorker: isRoleWorker(name, m),
      failure: failures.get(name),
      transcriptMtime: tr?.mtime || 0,
      ...(typeof m.workspace_mode === "string" && m.workspace_mode ? { workspace_mode: m.workspace_mode } : {}),
      ...(typeof m.workspace === "string" && m.workspace ? { workspace: m.workspace } : {}),
      ...(posts.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: "", lastPostTs: null }),
      ...chanFields,
    };
  });
  members.sort(
    (a, b) => (a.role === "coordinator" ? 0 : 1) - (b.role === "coordinator" ? 0 : 1) || a.name.localeCompare(b.name),
  );

  const nm = narratorName ? members.find((m) => m.name === narratorName) : null;
  const narratorState = narratorStateOf(nm);

  let unseenObj = {};
  if (member && channels.length) {
    const me = members.find((m) => m.name === member);
    if (me) {
      const { visible } = memberView(me.name, me.role, me.channels, messages, channels);
      unseenObj = { unseen: messages.filter((_, i) => !visible[i]).map((m) => m.seq) };
    }
  }

  return {
    conversationId,
    swarm: id,
    member,
    id,
    title,
    appData,
    dir,
    etag,
    head,
    members,
    messages,
    ...(channels.length ? { channels } : {}),
    edges: [...edges.values()],
    narrator: nm
      ? {
          name: nm.name,
          conversation_id: nm.conversation_id,
          state: narratorState,
          reason: nm.failure?.kind || "",
          detail: nm.failure?.text || "",
          last_read_seq: nm.last_read_seq,
          transcriptMtime: nm.transcriptMtime,
        }
      : null,
    narratorState,
    view: vf.view,
    ...(plan ? { plan } : {}),
    ...(posted.length ? { frames: posted } : {}),
    builtinOverview: true,
    graphTab: true,
    rawTab: true,
    allowedFiles,
    urlHosts: DEFAULT_URL_HOSTS,
    systemAttention: systemAttention(members, now),
    raw: {
      members: membersFile.text || "",
      board: readTail(boardFile.text || "", RAW_TAIL_BYTES),
      view: vf.rawJson,
    },
    ...unseenObj,
  };
}

function buildPreloadJs(conversationId) {
  return `(() => {
  const root = document.documentElement;
  const applyTheme = () => {
    const isLight = window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches;
    root.dataset.theme = isLight ? 'light' : 'dark';
    root.style.colorScheme = isLight ? 'light' : 'dark';
    if (isLight) {
      root.style.setProperty('--background', '#f8f8f7');
      root.style.setProperty('--foreground', '#0b0b0b');
      root.style.setProperty('--secondary-foreground', '#52514e');
      root.style.setProperty('--card', '#ffffff');
      root.style.setProperty('--secondary', '#f1f1ef');
      root.style.setProperty('--muted', '#f4f4f2');
      root.style.setProperty('--border', '#e7e6e2');
      root.style.setProperty('--card-border', '#e7e6e2');
      root.style.setProperty('--primary', '#2a78d6');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#0ca30c');
      root.style.setProperty('--sw-warning', '#d99a0b');
      root.style.setProperty('--sw-error', '#d03b3b');
    } else {
      root.style.setProperty('--background', '#141413');
      root.style.setProperty('--foreground', '#ededec');
      root.style.setProperty('--secondary-foreground', '#b5b4b0');
      root.style.setProperty('--card', '#1d1d1c');
      root.style.setProperty('--secondary', '#262625');
      root.style.setProperty('--muted', '#1a1a19');
      root.style.setProperty('--border', '#2f2f2d');
      root.style.setProperty('--card-border', '#2f2f2d');
      root.style.setProperty('--primary', '#4a90e2');
      root.style.setProperty('--muted-foreground', '#8a8984');
      root.style.setProperty('--sw-success', '#2cc28c');
      root.style.setProperty('--sw-warning', '#f0b429');
      root.style.setProperty('--sw-error', '#e05252');
    }
  };
  applyTheme();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', applyTheme);
  }
  window.sidecar = window.sidecar || {
    conversationId: ${JSON.stringify(conversationId)},
    ui: {
      toggleConversation() {},
      toggleAuxPane() {},
    },
  };
})();
`;
}

function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end(JSON.stringify(data));
}

export function createAgyPanelServer(brainDir) {
  const absBrain = path.resolve(brainDir);
  if (!fs.existsSync(absBrain)) {
    throw new Error(`brain directory not found: ${absBrain}`);
  }
  const convId = path.basename(absBrain);
  const preloadJs = buildPreloadJs(convId);

  return http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");

    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("ok\n");
      return;
    }

    if (req.method === "GET" && url.pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
      });
      res.end(preloadJs);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/swarm") {
      try {
        const snap = readAgySwarmSnapshot(absBrain);
        const reqEtag = url.searchParams.get("etag") || "";
        if (snap.swarm && reqEtag && reqEtag === snap.etag) {
          return sendJson(res, 200, {
            conversationId: snap.conversationId,
            swarm: snap.swarm,
            member: snap.member,
            unchanged: true,
            etag: snap.etag,
          });
        }
        return sendJson(res, 200, snap);
      } catch (err) {
        return sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
      }
    }

    if (req.method === "GET" && url.pathname === "/api/frame") {
      const target = url.searchParams.get("path") || "";
      const resolved = resolveBrainSwarm(absBrain);
      if (!resolved.swarm || !target) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const snap = readAgySwarmSnapshot(absBrain);
      const reelFrames = Array.isArray(snap.view?.json?.reel?.frames) ? snap.view.json.reel.frames : [];
      const listed =
        reelFrames.some((f) => f && f.path === target) ||
        (Array.isArray(snap.frames) && snap.frames.some((f) => f && f.path === target));
      const mime = FRAME_EXT[path.extname(target).toLowerCase()];
      let brainReal;
      try {
        brainReal = fs.realpathSync(resolved.brainRoot);
      } catch {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      const rootWithSep = brainReal.endsWith(path.sep) ? brainReal : brainReal + path.sep;
      const real = listed && mime ? canonicalFile(target, rootWithSep) : null;
      if (!real) {
        res.writeHead(404);
        res.end("not found");
        return;
      }
      try {
        if (fs.statSync(real).size > MAX_FRAME_BYTES) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "private, max-age=3600",
          "Referrer-Policy": "no-referrer",
        });
        fs.createReadStream(real).pipe(res);
      } catch {
        res.writeHead(404);
        res.end("not found");
      }
      return;
    }

    if (req.method === "GET") {
      const relPath = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
      const safeRel = path.normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
      const filePath = path.join(ASSETS_DIR, safeRel);
      if (filePath.startsWith(ASSETS_DIR + path.sep) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        const ext = path.extname(filePath).toLowerCase();
        const mime =
          safeRel === "narrator_bootstrap.js"
            ? "text/plain; charset=utf-8"
            : STATIC_MIME[ext] || "application/octet-stream";
        res.writeHead(200, {
          "Content-Type": mime,
          "Cache-Control": "no-store",
          "Referrer-Policy": "no-referrer",
        });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("not found\n");
  });
}

function pidPaths(brainDir) {
  const scratch = path.join(path.resolve(brainDir), "scratch");
  return {
    scratch,
    pidPath: path.join(scratch, ".agy-swarm-panel.pid"),
    portPath: path.join(scratch, ".agy-swarm-panel.port"),
  };
}

export function stopAgyPanel(brainDir) {
  const { pidPath, portPath } = pidPaths(brainDir);
  let stopped = false;
  if (fs.existsSync(pidPath)) {
    const pid = Number(fs.readFileSync(pidPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
        stopped = true;
      } catch (err) {
        if (!err || err.code !== "ESRCH") throw err;
      }
    }
    fs.rmSync(pidPath, { force: true });
  }
  fs.rmSync(portPath, { force: true });
  return stopped;
}

function parseFlags(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help" || a === "--json") {
      flags[a === "-h" ? "--help" : a] = true;
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      if (eq !== -1) flags[a.slice(0, eq)] = a.slice(eq + 1);
      else {
        if (i + 1 >= argv.length) throw new Error(`missing value for ${a}`);
        flags[a] = argv[++i];
      }
    } else {
      positional.push(a);
    }
  }
  return { positional, flags };
}

function main(argv = process.argv.slice(2)) {
  const { positional, flags } = parseFlags(argv);
  const [cmd] = positional;
  if (!cmd || flags["--help"]) {
    process.stdout.write(`AGY Native Swarm -> T3 Preview Pane Bridge (swarm_board UI)

Usage:
  agy-swarm-panel.mjs serve --brain <artifactDir> [--port 0] [--json]
  agy-swarm-panel.mjs stop --brain <artifactDir> [--json]
  agy-swarm-panel.mjs snapshot --brain <artifactDir>
`);
    return;
  }
  const brainDir = flags["--brain"];
  if (!brainDir) throw new Error("--brain <artifactDir> is required");

  if (cmd === "snapshot") {
    process.stdout.write(`${JSON.stringify(readAgySwarmSnapshot(brainDir), null, 2)}\n`);
    return;
  }
  if (cmd === "stop") {
    const stopped = stopAgyPanel(brainDir);
    if (flags["--json"]) process.stdout.write(`${JSON.stringify({ stopped })}\n`);
    else process.stdout.write(stopped ? "Stopped AGY Swarm Pane server\n" : "No running AGY Swarm Pane server\n");
    return;
  }
  if (cmd === "serve") {
    const port = flags["--port"] !== undefined ? Number(flags["--port"]) : 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`invalid --port "${flags["--port"]}"`);
    stopAgyPanel(brainDir);
    const { scratch, pidPath, portPath } = pidPaths(brainDir);
    fs.mkdirSync(scratch, { recursive: true });
    const server = createAgyPanelServer(brainDir);
    const shutdown = () => {
      fs.rmSync(pidPath, { force: true });
      fs.rmSync(portPath, { force: true });
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
    server.listen(port, "127.0.0.1", () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : port;
      fs.writeFileSync(pidPath, `${process.pid}\n`, "utf8");
      fs.writeFileSync(portPath, `${boundPort}\n`, "utf8");
      if (flags["--json"]) {
        process.stdout.write(
          `${JSON.stringify({ port: boundPort, url: `http://127.0.0.1:${boundPort}/`, pid: process.pid })}\n`,
        );
      } else {
        process.stdout.write(`PORT=${boundPort}\nURL=http://127.0.0.1:${boundPort}/\nPID=${process.pid}\n`);
      }
    });
    return;
  }
  throw new Error(`unknown command "${cmd}"`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (err) {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}
