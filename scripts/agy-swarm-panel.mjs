#!/usr/bin/env node
// Live T3 Code Preview pane server for Antigravity native `/swarm` sessions.
// Reads <brainDir>/.system_generated/logs/transcript_full.jsonl (or transcript.jsonl)
// plus Overview artifacts and screenshots in <brainDir>, mirroring AGY's Swarm UI Pane:
// Overview (Goal, Work Groups, Screenshot Timeline), Roster, Shared Board, and Artifacts.
// Zero external dependencies; binds strictly to 127.0.0.1.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";

const IMAGE_MIME = new Map([
  [".png", "image/png"],
  [".jpg", "image/jpeg"],
  [".jpeg", "image/jpeg"],
  [".webp", "image/webp"],
  [".gif", "image/gif"],
]);

const SKIP_DIRS = new Set([".system_generated", "node_modules", ".git", "scratch"]);
const OVERVIEW_NAME_RE = /(?:swarm[_-]?(?:pane|overview)|overview|status|dashboard)\.(?:json|md)$/i;

export function decodeToolArg(val) {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!trimmed) return "";
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    /^-?\d+(?:\.\d+)?$/.test(trimmed)
  ) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return val;
    }
  }
  return val;
}

function decodeArgsObject(raw) {
  if (!raw || typeof raw !== "object") return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    out[k] = decodeToolArg(v);
  }
  return out;
}

function normalizeState(raw) {
  const s = String(raw || "").toLowerCase();
  if (s.includes("work") || s.includes("run") || s.includes("active") || s.includes("progress")) return "working";
  if (s.includes("wait") || s.includes("idle") || s.includes("sleep")) return "waiting";
  if (s.includes("kill") || s.includes("dead") || s.includes("remov")) return "killed";
  if (s.includes("stop") || s.includes("pause")) return "stopped";
  return null;
}

function parseStatusText(text, roster, at) {
  if (!text) return;
  // Try JSON payload first.
  const trimmed = String(text).trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      const list = Array.isArray(parsed) ? parsed : parsed.members || parsed.workers || parsed.roster || [];
      if (Array.isArray(list)) {
        for (const item of list) {
          if (!item || !item.name) continue;
          const name = String(item.name).toLowerCase();
          const st = normalizeState(item.state || item.status);
          const cur = roster.get(name) || {
            name,
            model: "inherit",
            workspace: "inherit",
            state: "working",
            owner: "coordinator",
            fork: null,
            group: name.replace(/-\d+$/, ""),
            brief: "",
            createdAt: at,
            updatedAt: at,
          };
          if (st) cur.state = st;
          if (item.model) cur.model = String(item.model);
          if (item.workspace) cur.workspace = String(item.workspace);
          cur.updatedAt = at;
          roster.set(name, cur);
        }
        return;
      }
    } catch {
      // Fall through to line-based parsing.
    }
  }

  for (const line of String(text).split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    // Matches formats like: "alice | claude-opus | working", "- alice (model): waiting", "alice [working] model"
    const m =
      clean.match(/^[-*\s]*@?([a-z0-9][a-z0-9_-]{0,23})\s*(?:\|\s*([^|]+?)\s*\|\s*(working|waiting|stopped|killed)|\(([^)]+)\)\s*[:|-]\s*(working|waiting|stopped|killed)|[:|-]\s*(working|waiting|stopped|killed)(?:\s*\(([^)]+)\))?)/i);
    if (!m) continue;
    const name = m[1].toLowerCase();
    if (name === "name" || name === "member" || name === "worker") continue;
    const st = normalizeState(m[3] || m[5] || m[6]);
    const model = (m[2] || m[4] || m[7] || "").trim();
    const cur = roster.get(name);
    if (cur) {
      if (st) cur.state = st;
      if (model && !normalizeState(model)) cur.model = model;
      cur.updatedAt = at;
    }
  }
}

function stripUserPromptNoise(content) {
  const s = String(content || "");
  const m = s.match(/User message:\s*([\s\S]*?)(?:<\/user_request>|$)/i);
  if (m) return m[1].trim();
  const req = s.match(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i);
  if (req) {
    return req[1]
      .replace(/<t3_code_instructions>[\s\S]*?<\/t3_code_instructions>/gi, "")
      .replace(/<runtime_info>[\s\S]*?<\/runtime_info>/gi, "")
      .trim();
  }
  return s.trim();
}

export function parseTranscript(jsonlText) {
  const lines = String(jsonlText || "").split(/\r?\n/).filter((l) => l.trim());
  const steps = [];
  for (const line of lines) {
    try {
      steps.push(JSON.parse(line));
    } catch {
      // Ignore partial line while writer is flushing.
    }
  }

  let title = "";
  let inferredGoal = "";
  const roster = new Map();
  const board = [];
  let seq = 0;

  const pushBoard = ({ at, from, kind, body, meta }) => {
    const clean = String(body || "").trim();
    if (!clean) return;
    seq += 1;
    board.push({ seq, at: at || "", from: from || "system", kind: kind || "message", body: clean, meta: meta || null });
  };

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    const at = step.created_at || "";

    if (step.type === "USER_INPUT") {
      const text = stripUserPromptNoise(step.content || "");
      if (!text) continue;
      if (!inferredGoal && /\/swarm\b/i.test(text)) {
        inferredGoal = text.replace(/^\/swarm\s*/i, "").trim() || text;
      } else if (!inferredGoal && text.length > 0 && text.length < 800) {
        inferredGoal = text;
      }
      // Capture incoming swarm board messages delivered as user/peer messages.
      const boardMsg = text.match(/^\[?(?:swarm|board)[^\]]*\]?\s*@?([a-z0-9][a-z0-9_-]{0,23})[:\s]+([\s\S]+)/i);
      if (boardMsg) {
        const sender = boardMsg[1].toLowerCase();
        pushBoard({ at, from: sender, kind: "board", body: boardMsg[2] });
        if (roster.has(sender)) roster.get(sender).updatedAt = at;
      } else if (/\/swarm\b/i.test(text) || /@[a-z0-9][a-z0-9_-]{0,23}/i.test(text)) {
        pushBoard({ at, from: "user", kind: "message", body: text.slice(0, 2000) });
      }
      continue;
    }

    // Incoming agent/swarm message step types (defensive across AGY runtime variants).
    if (
      step.source === "AGENT_MESSAGE" ||
      step.source === "SWARM" ||
      step.type === "SWARM_MESSAGE" ||
      step.type === "INCOMING_MESSAGE"
    ) {
      const sender = String(step.sender || step.from || "worker").toLowerCase();
      pushBoard({ at, from: sender, kind: "board", body: step.content || step.message || "" });
      if (roster.has(sender)) roster.get(sender).updatedAt = at;
      continue;
    }

    if (step.type === "PLANNER_RESPONSE" && Array.isArray(step.tool_calls)) {
      // Collect the following GENERIC tool-result steps in order.
      const results = [];
      for (let j = i + 1; j < steps.length && results.length < step.tool_calls.length; j++) {
        if (steps[j].type === "GENERIC") results.push(steps[j]);
        else if (steps[j].type === "PLANNER_RESPONSE" || steps[j].type === "USER_INPUT") break;
      }

      step.tool_calls.forEach((tc, idx) => {
        const toolName = String(tc.name || "");
        const args = decodeArgsObject(tc.args);
        const resStep = results[idx];
        const resContent = resStep ? String(resStep.content || "") : "";

        if (toolName === "swarm" || toolName.endsWith(":swarm")) {
          const action = String(args.action || "").toLowerCase();
          if (action === "title" && args.title) {
            title = String(args.title);
            pushBoard({ at, from: "coordinator", kind: "lifecycle", body: `Title set to "${title}"` });
          } else if (action === "add" && args.name) {
            const base = String(args.name).toLowerCase();
            const workspace = String(args.workspace || "inherit");
            const model = String(args.model || step.model || "inherit");
            const fork = args.fork ? String(args.fork) : null;
            const brief = String(args.brief || "");
            const tasks = Array.isArray(args.tasks) ? args.tasks : null;
            const count = tasks ? tasks.length : Number.isInteger(args.n) && args.n > 1 ? args.n : 1;

            const names =
              tasks || count > 1
                ? Array.from({ length: count }, (_, k) => `${base}-${k + 1}`)
                : [base];

            names.forEach((memberName, k) => {
              const slice = tasks ? `\nSlice: ${tasks[k]}` : "";
              roster.set(memberName, {
                name: memberName,
                model,
                workspace,
                state: "working",
                owner: "coordinator",
                fork,
                group: base,
                brief: `${brief}${slice}`.trim(),
                createdAt: at,
                updatedAt: at,
              });
              pushBoard({
                at,
                from: "coordinator",
                kind: "brief",
                body: `@${memberName} ${brief}${slice}`.trim(),
                meta: { workspace, model, fork },
              });
            });
          } else if (action === "model") {
            const target = String(args.name || "coordinator").toLowerCase();
            const nextModel = String(args.model || "");
            if (roster.has(target)) {
              const m = roster.get(target);
              if (nextModel) m.model = nextModel;
              m.state = "working";
              m.updatedAt = at;
            }
            pushBoard({
              at,
              from: "coordinator",
              kind: "lifecycle",
              body: `Switched @${target} model to ${nextModel || "(unspecified)"}`,
            });
          } else if (action === "kill" && args.name) {
            const target = String(args.name).toLowerCase();
            if (roster.has(target)) {
              roster.get(target).state = "killed";
              roster.get(target).updatedAt = at;
            }
            pushBoard({ at, from: "coordinator", kind: "lifecycle", body: `Killed @${target}` });
          } else if (action === "status") {
            parseStatusText(resContent, roster, resStep?.created_at || at);
          }
        } else if (toolName === "send_message" && args.Message) {
          const to = String(args.Recipient || "agent");
          pushBoard({ at, from: "coordinator", kind: "message", body: `@${to} ${args.Message}` });
        }
      });

      // Also capture coordinator's visible board response when it mentions swarm workers.
      if (step.response && roster.size > 0) {
        const text = String(step.response).trim();
        if (text && /@[a-z0-9][a-z0-9_-]{0,23}/i.test(text)) {
          pushBoard({ at, from: "coordinator", kind: "board", body: text });
        }
      }
    }
  }

  return {
    title,
    inferredGoal,
    roster: Array.from(roster.values()),
    board,
  };
}

function walkBrainFiles(brainDir, rel = "", out = { artifacts: [], images: [] }) {
  const full = rel ? path.join(brainDir, rel) : brainDir;
  let entries;
  try {
    entries = fs.readdirSync(full, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (ent.name.startsWith(".") && ent.name !== ".user_uploaded") continue;
    if (SKIP_DIRS.has(ent.name)) continue;
    const nextRel = rel ? `${rel}/${ent.name}` : ent.name;
    const nextFull = path.join(brainDir, nextRel);
    if (ent.isDirectory()) {
      walkBrainFiles(brainDir, nextRel, out);
    } else if (ent.isFile()) {
      const ext = path.extname(ent.name).toLowerCase();
      let stat;
      try {
        stat = fs.statSync(nextFull);
      } catch {
        continue;
      }
      if (IMAGE_MIME.has(ext)) {
        out.images.push({
          relPath: nextRel,
          name: ent.name,
          mtimeMs: stat.mtimeMs,
          at: new Date(stat.mtimeMs).toISOString(),
          size: stat.size,
        });
      } else if (ext === ".md" || ext === ".json" || ext === ".txt") {
        out.artifacts.push({
          relPath: nextRel,
          name: ent.name,
          ext,
          mtimeMs: stat.mtimeMs,
          at: new Date(stat.mtimeMs).toISOString(),
          size: stat.size,
        });
      }
    }
  }
  return out;
}

function parseMarkdownOverview(mdText) {
  let title = "";
  let goal = "";
  const groups = [];
  const captionMap = new Map();

  // Extract image captions like ![caption](path/to/img.png)
  const imgRe = /!\[([^\]]*)\]\(([^)]+)\)/g;
  let im;
  while ((im = imgRe.exec(mdText)) !== null) {
    const caption = im[1].trim();
    const imgPath = im[2].trim();
    if (caption) {
      captionMap.set(path.basename(imgPath), caption);
      captionMap.set(imgPath, caption);
    }
  }

  const lines = mdText.split(/\r?\n/);
  let section = "";
  let currentGroup = null;
  const goalLines = [];

  for (const raw of lines) {
    const line = raw.trim();
    if (!title && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, "").trim();
      continue;
    }
    const h2 = line.match(/^##\s+(.+)/);
    if (h2) {
      const heading = h2[1].trim();
      if (/^goal\b/i.test(heading)) {
        section = "goal";
        currentGroup = null;
      } else if (/screenshot|timeline/i.test(heading)) {
        section = "timeline";
        currentGroup = null;
      } else if (/group|workstream|track|work\b|task|progress/i.test(heading)) {
        section = "groups";
        currentGroup = null;
      } else {
        section = "groups";
        currentGroup = { title: heading, status: "in_progress", items: [], workers: [] };
        groups.push(currentGroup);
      }
      continue;
    }
    const h3 = line.match(/^###\s+(.+)/);
    if (h3 && section === "groups") {
      const rawTitle = h3[1].trim();
      const statusMatch = rawTitle.match(/\[([^\]]+)\]\s*$/);
      const status = statusMatch ? statusMatch[1].trim().toLowerCase() : "in_progress";
      currentGroup = {
        title: rawTitle.replace(/\s*\[[^\]]+\]\s*$/, "").trim(),
        status,
        items: [],
        workers: [],
      };
      groups.push(currentGroup);
      continue;
    }
    if (section === "goal" && line && !line.startsWith("---")) {
      goalLines.push(line);
      continue;
    }
    if (section === "groups" && /^[-*]\s+/.test(line)) {
      const itemText = line.replace(/^[-*]\s+/, "");
      const check = itemText.match(/^\[(x|X| |~|-)\]\s*(.+)/);
      if (!currentGroup) {
        currentGroup = { title: "Work Items", status: "in_progress", items: [], workers: [] };
        groups.push(currentGroup);
      }
      const text = check ? check[2].trim() : itemText;
      const done = check ? check[1].toLowerCase() === "x" : false;
      currentGroup.items.push({ text, done });
      for (const wm of text.matchAll(/@([a-z0-9][a-z0-9_-]{0,23})/gi)) {
        const handle = wm[1].toLowerCase();
        if (!currentGroup.workers.includes(handle)) currentGroup.workers.push(handle);
      }
    }
  }

  goal = goalLines.join(" ").trim();
  for (const g of groups) {
    if (g.items.length > 0 && g.items.every((it) => it.done)) g.status = "done";
  }
  return { title, goal, groups, captionMap };
}

function parseJsonOverview(jsonText) {
  const data = JSON.parse(jsonText);
  const title = typeof data.title === "string" ? data.title : "";
  const goal = typeof data.goal === "string" ? data.goal : "";
  const rawGroups = Array.isArray(data.groups)
    ? data.groups
    : Array.isArray(data.workstreams)
      ? data.workstreams
      : [];
  const groups = rawGroups.map((g) => ({
    title: String(g.title || g.name || "Group"),
    status: String(g.status || g.state || "in_progress").toLowerCase(),
    summary: g.summary ? String(g.summary) : "",
    workers: Array.isArray(g.workers) ? g.workers.map(String) : Array.isArray(g.members) ? g.members.map(String) : [],
    items: Array.isArray(g.items || g.tasks)
      ? (g.items || g.tasks).map((it) =>
          typeof it === "string"
            ? { text: it, done: false }
            : { text: String(it.text || it.title || it.name || ""), done: Boolean(it.done || it.status === "done") },
        )
      : [],
  }));
  const captionMap = new Map();
  const shots = Array.isArray(data.screenshots) ? data.screenshots : Array.isArray(data.timeline) ? data.timeline : [];
  for (const s of shots) {
    if (!s || typeof s !== "object") continue;
    const p = String(s.path || s.file || s.src || "");
    const c = String(s.caption || s.label || s.title || "");
    if (p && c) {
      captionMap.set(path.basename(p), c);
      captionMap.set(p, c);
    }
  }
  return { title, goal, groups, captionMap };
}

function synthesizeGroupsFromRoster(roster) {
  const byGroup = new Map();
  for (const m of roster) {
    const key = m.group || m.name;
    if (!byGroup.has(key)) {
      byGroup.set(key, { title: key, status: "in_progress", summary: "", workers: [], items: [] });
    }
    const g = byGroup.get(key);
    g.workers.push(m.name);
    g.items.push({
      text: `@${m.name} (${m.state}) — ${(m.brief || "assigned").slice(0, 140)}`,
      done: m.state === "killed",
    });
  }
  for (const g of byGroup.values()) {
    const states = g.workers.map((w) => roster.find((m) => m.name === w)?.state);
    if (states.every((s) => s === "killed")) g.status = "done";
    else if (states.some((s) => s === "working")) g.status = "working";
    else if (states.every((s) => s === "waiting")) g.status = "waiting";
  }
  return Array.from(byGroup.values());
}

export function readAgySwarmSnapshot(brainDir) {
  const absBrain = path.resolve(brainDir);
  if (!fs.existsSync(absBrain)) {
    throw new Error(`brain directory not found: ${absBrain}`);
  }

  const fullLog = path.join(absBrain, ".system_generated", "logs", "transcript_full.jsonl");
  const compactLog = path.join(absBrain, ".system_generated", "logs", "transcript.jsonl");
  const logPath = fs.existsSync(fullLog) ? fullLog : fs.existsSync(compactLog) ? compactLog : null;
  const transcriptText = logPath ? fs.readFileSync(logPath, "utf8") : "";
  const parsed = parseTranscript(transcriptText);

  const scanned = walkBrainFiles(absBrain);
  scanned.images.sort((a, b) => a.mtimeMs - b.mtimeMs);
  scanned.artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);

  // Pick the best Overview artifact if coordinator wrote one for `swarm_pane`.
  const overviewFile =
    scanned.artifacts.find((a) => OVERVIEW_NAME_RE.test(a.name)) ||
    scanned.artifacts.find((a) => a.ext === ".md" && !a.relPath.includes("/")) ||
    null;

  let overview = { title: "", goal: "", groups: [], captionMap: new Map() };
  let overviewSource = null;
  if (overviewFile) {
    try {
      const content = fs.readFileSync(path.join(absBrain, overviewFile.relPath), "utf8");
      overview =
        overviewFile.ext === ".json" ? parseJsonOverview(content) : parseMarkdownOverview(content);
      overviewSource = overviewFile.relPath;
    } catch {
      // Malformed/mid-write overview file; fall back gracefully.
    }
  }

  const groups = overview.groups.length > 0 ? overview.groups : synthesizeGroupsFromRoster(parsed.roster);
  const screenshots = scanned.images.map((img) => ({
    ...img,
    caption: overview.captionMap.get(img.relPath) || overview.captionMap.get(img.name) || img.name,
  }));

  return {
    brainDir: absBrain,
    conversationId: path.basename(absBrain),
    title: parsed.title || overview.title || `Swarm (${path.basename(absBrain).slice(0, 8)})`,
    goal: overview.goal || parsed.inferredGoal || "Waiting for coordinator goal / overview...",
    overviewSource,
    groups,
    screenshots,
    roster: parsed.roster,
    board: parsed.board,
    artifacts: scanned.artifacts,
    updatedAt: new Date().toISOString(),
  };
}

function resolveSafeChild(brainDir, relPath) {
  const realRoot = fs.realpathSync(brainDir);
  const candidate = path.resolve(realRoot, String(relPath || ""));
  if (!candidate.startsWith(`${realRoot}${path.sep}`)) return null;
  if (!fs.existsSync(candidate)) return null;
  const realCandidate = fs.realpathSync(candidate);
  if (!realCandidate.startsWith(`${realRoot}${path.sep}`)) return null;
  return realCandidate;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function livePaneHtml(conversationId) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>AGY Swarm Pane — ${escapeHtml(conversationId.slice(0, 8))}</title>
<style>
  :root {
    --bg: #0e1015; --card: #151922; --sub: #1c2230; --border: #283042;
    --fg: #e7ecf4; --muted: #8a95a8; --info: #3b82f6; --ok: #22c55e;
    --warn: #eab308; --err: #ef4444; --accent: #818cf8;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7fa; --card: #ffffff; --sub: #eef1f6; --border: #d8dfe9;
      --fg: #141923; --muted: #5c6678; --info: #2563eb; --ok: #16a34a;
      --warn: #ca8a04; --err: #dc2626; --accent: #4f46e5;
    }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 13px/1.45 system-ui, -apple-system, sans-serif; }
  .shell { max-width: 1120px; margin: 0 auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
  header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; }
  h1 { margin: 0; font-size: 16px; display: flex; align-items: center; gap: 8px; }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--ok); display: inline-block; }
  .dot.err { background: var(--err); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  .muted { color: var(--muted); }
  .pills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .pill { padding: 2px 8px; border-radius: 999px; background: var(--sub); border: 1px solid var(--border); font-size: 11px; font-weight: 600; }
  .tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); padding-bottom: 8px; flex-wrap: wrap; }
  .tab { background: transparent; color: var(--muted); border: 1px solid transparent; border-radius: 8px; padding: 5px 12px; font-size: 12px; font-weight: 600; cursor: pointer; }
  .tab.active { background: var(--card); color: var(--fg); border-color: var(--border); }
  .layout { display: grid; grid-template-columns: minmax(0, 1fr) 260px; gap: 12px; align-items: start; }
  @media (max-width: 780px) { .layout { grid-template-columns: 1fr; } }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 12px; }
  .stack { display: flex; flex-direction: column; gap: 10px; }
  .label { font-size: 11px; font-weight: 600; text-transform: uppercase; letter-spacing: 0.05em; color: var(--muted); margin-bottom: 6px; display: flex; justify-content: space-between; align-items: center; }
  .groups { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 8px; }
  .group { background: var(--sub); border: 1px solid var(--border); border-radius: 8px; padding: 10px; display: flex; flex-direction: column; gap: 6px; }
  .row { display: flex; justify-content: space-between; align-items: center; gap: 6px; }
  .badge { padding: 1px 7px; border-radius: 999px; font-size: 10px; font-weight: 700; text-transform: uppercase; white-space: nowrap; }
  .st-working, .st-in_progress { background: var(--info); color: #fff; }
  .st-waiting, .st-done { background: var(--ok); color: #fff; }
  .st-stopped, .st-blocked { background: var(--warn); color: #111; }
  .st-killed { background: var(--sub); color: var(--muted); text-decoration: line-through; }
  .checklist { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 3px; font-size: 12px; }
  .checklist li.done { color: var(--muted); text-decoration: line-through; }
  .timeline { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 8px; }
  .shot { background: var(--sub); border: 1px solid var(--border); border-radius: 8px; overflow: hidden; cursor: pointer; display: flex; flex-direction: column; }
  .shot img { width: 100%; height: 120px; object-fit: cover; display: block; background: var(--bg); }
  .shot-cap { padding: 6px 8px; font-size: 11px; display: flex; flex-direction: column; gap: 2px; }
  .roster-item { background: var(--sub); border: 1px solid var(--border); border-radius: 8px; padding: 8px 10px; cursor: pointer; display: flex; flex-direction: column; gap: 3px; }
  .roster-item.active, .roster-item:hover { border-color: var(--accent); }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; align-items: center; }
  .chip { background: var(--sub); color: var(--fg); border: 1px solid var(--border); border-radius: 999px; padding: 3px 10px; font-size: 11px; cursor: pointer; }
  .chip.active { border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .search { margin-left: auto; background: var(--sub); color: var(--fg); border: 1px solid var(--border); border-radius: 8px; padding: 4px 8px; font: inherit; font-size: 12px; width: 170px; }
  .feed { display: flex; flex-direction: column; gap: 8px; max-height: 540px; overflow-y: auto; padding-right: 4px; }
  .post { background: var(--sub); border-radius: 8px; padding: 8px 10px; }
  .post-head { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; margin-bottom: 4px; }
  .kind { font-size: 10px; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--border); color: var(--muted); }
  .post-body { white-space: pre-wrap; overflow-wrap: anywhere; }
  .mention { color: var(--accent); font-weight: 600; }
  .art-list { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 8px; }
  pre.art-view { margin: 0; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--sub); padding: 10px; border-radius: 8px; max-height: 520px; overflow-y: auto; font: 12px/1.45 ui-monospace, SFMono-Regular, Menlo, monospace; }
  .lightbox { display: none; position: fixed; inset: 0; background: rgba(0,0,0,0.82); z-index: 50; padding: 20px; align-items: center; justify-content: center; flex-direction: column; gap: 10px; }
  .lightbox.open { display: flex; }
  .lightbox img { max-width: 92vw; max-height: 82vh; border-radius: 8px; border: 1px solid var(--border); }
  .lightbox .cap { color: #fff; font-size: 13px; }
</style>
</head>
<body>
<div class="shell">
  <header>
    <h1><span id="dot" class="dot"></span><span id="title">AGY Swarm Pane</span><span id="cid" class="mono muted"></span></h1>
    <div class="pills" id="counts"></div>
  </header>
  <nav class="tabs" id="tabs"></nav>
  <div class="layout">
    <main id="main" class="stack"></main>
    <aside class="card stack">
      <div class="label"><span>Roster</span><span id="rosterCount" class="mono">0</span></div>
      <div id="roster" class="stack"></div>
    </aside>
  </div>
</div>
<div id="lightbox" class="lightbox" onclick="this.classList.remove('open')">
  <img id="lbImg" alt="" />
  <div id="lbCap" class="cap"></div>
</div>
<script>
const ui = { tab: "overview", filterKind: "all", filterMember: null, query: "", artifact: null, artifactText: "", snap: null };
const el = (id) => document.getElementById(id);

function ageStr(iso) {
  if (!iso) return "-";
  const s = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  return m < 60 ? m + "m" : Math.floor(m / 60) + "h" + (m % 60) + "m";
}

function appendMentions(parent, text) {
  const re = /(^|[\\s([{"'])@([a-z0-9][a-z0-9_-]{0,23})(?![a-z0-9_-]|\\.[a-z0-9])/gi;
  let last = 0, m;
  while ((m = re.exec(text)) !== null) {
    const start = m.index + m[1].length;
    if (start > last) parent.appendChild(document.createTextNode(text.slice(last, start)));
    const sp = document.createElement("span");
    sp.className = "mention";
    sp.textContent = "@" + m[2];
    parent.appendChild(sp);
    last = start + 1 + m[2].length;
  }
  if (last < text.length) parent.appendChild(document.createTextNode(text.slice(last)));
}

function statusClass(s) {
  const k = String(s || "").toLowerCase().replace(/\\s+/g, "_");
  if (["working", "waiting", "stopped", "killed", "done", "blocked", "in_progress"].includes(k)) return "st-" + k;
  return "st-in_progress";
}

function renderTabs(snap) {
  const tabsEl = el("tabs");
  tabsEl.replaceChildren();
  const defs = [
    ["overview", "Overview"],
    ["board", "Board (" + snap.board.length + ")"],
    ["artifacts", "Artifacts (" + snap.artifacts.length + ")"],
  ];
  for (const [id, label] of defs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "tab" + (ui.tab === id ? " active" : "");
    b.textContent = label;
    b.onclick = () => { ui.tab = id; renderAll(); };
    tabsEl.appendChild(b);
  }
}

function renderRoster(snap) {
  el("rosterCount").textContent = String(snap.roster.length);
  const box = el("roster");
  box.replaceChildren();
  if (snap.roster.length === 0) {
    const d = document.createElement("div");
    d.className = "muted";
    d.textContent = "No workers spawned yet.";
    box.appendChild(d);
    return;
  }
  for (const m of snap.roster) {
    const item = document.createElement("div");
    item.className = "roster-item" + (ui.filterMember === m.name ? " active" : "");
    item.onclick = () => {
      ui.filterMember = ui.filterMember === m.name ? null : m.name;
      if (ui.filterMember) ui.tab = "board";
      renderAll();
    };
    const r1 = document.createElement("div");
    r1.className = "row";
    const nm = document.createElement("strong");
    nm.textContent = "@" + m.name;
    const st = document.createElement("span");
    st.className = "badge " + statusClass(m.state);
    st.textContent = m.state;
    r1.append(nm, st);
    const meta = document.createElement("div");
    meta.className = "mono muted";
    meta.textContent = m.model + " · " + m.workspace + (m.fork ? " · fork:" + m.fork : "");
    const age = document.createElement("div");
    age.className = "mono muted";
    age.textContent = "updated " + ageStr(m.updatedAt) + " ago";
    item.append(r1, meta, age);
    box.appendChild(item);
  }
}

function renderOverview(snap, main) {
  const goalCard = document.createElement("div");
  goalCard.className = "card";
  const gl = document.createElement("div");
  gl.className = "label";
  gl.textContent = snap.overviewSource ? "Goal · " + snap.overviewSource : "Goal";
  const gb = document.createElement("div");
  gb.textContent = snap.goal;
  goalCard.append(gl, gb);
  main.appendChild(goalCard);

  const grpCard = document.createElement("div");
  grpCard.className = "card";
  const grl = document.createElement("div");
  grl.className = "label";
  grl.textContent = "Groups of Work (" + snap.groups.length + ")";
  grpCard.appendChild(grl);
  if (snap.groups.length === 0) {
    const em = document.createElement("div");
    em.className = "muted";
    em.textContent = "No work groups yet.";
    grpCard.appendChild(em);
  } else {
    const grid = document.createElement("div");
    grid.className = "groups";
    for (const g of snap.groups) {
      const c = document.createElement("div");
      c.className = "group";
      const top = document.createElement("div");
      top.className = "row";
      const t = document.createElement("strong");
      t.textContent = g.title;
      const b = document.createElement("span");
      b.className = "badge " + statusClass(g.status);
      b.textContent = g.status;
      top.append(t, b);
      c.appendChild(top);
      if (g.workers && g.workers.length) {
        const w = document.createElement("div");
        w.className = "mono muted";
        w.textContent = g.workers.map((x) => "@" + x).join(" ");
        c.appendChild(w);
      }
      if (g.summary) {
        const sm = document.createElement("div");
        sm.className = "muted";
        sm.textContent = g.summary;
        c.appendChild(sm);
      }
      if (g.items && g.items.length) {
        const ul = document.createElement("ul");
        ul.className = "checklist";
        for (const it of g.items) {
          const li = document.createElement("li");
          if (it.done) li.className = "done";
          li.textContent = (it.done ? "✓ " : "○ ") + it.text;
          ul.appendChild(li);
        }
        c.appendChild(ul);
      }
      grid.appendChild(c);
    }
    grpCard.appendChild(grid);
  }
  main.appendChild(grpCard);

  const tlCard = document.createElement("div");
  tlCard.className = "card";
  const tll = document.createElement("div");
  tll.className = "label";
  tll.textContent = "Screenshot Timeline (" + snap.screenshots.length + ")";
  tlCard.appendChild(tll);
  if (snap.screenshots.length === 0) {
    const em = document.createElement("div");
    em.className = "muted";
    em.textContent = "No screenshots saved in brain directory yet.";
    tlCard.appendChild(em);
  } else {
    const grid = document.createElement("div");
    grid.className = "timeline";
    for (const sh of snap.screenshots) {
      const card = document.createElement("div");
      card.className = "shot";
      const src = "/asset?path=" + encodeURIComponent(sh.relPath) + "&v=" + Math.floor(sh.mtimeMs);
      const img = document.createElement("img");
      img.src = src;
      img.alt = sh.caption;
      img.loading = "lazy";
      const cap = document.createElement("div");
      cap.className = "shot-cap";
      const c1 = document.createElement("div");
      c1.textContent = sh.caption;
      const c2 = document.createElement("div");
      c2.className = "mono muted";
      c2.textContent = sh.at.slice(11, 19);
      cap.append(c1, c2);
      card.append(img, cap);
      card.onclick = () => {
        el("lbImg").src = src;
        el("lbCap").textContent = sh.caption + " (" + sh.relPath + ")";
        el("lightbox").classList.add("open");
      };
      grid.appendChild(card);
    }
    tlCard.appendChild(grid);
  }
  main.appendChild(tlCard);
}

function renderBoard(snap, main) {
  const card = document.createElement("div");
  card.className = "card";
  const filters = document.createElement("div");
  filters.className = "filters";
  for (const k of ["all", "brief", "board", "message", "lifecycle"]) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (ui.filterKind === k ? " active" : "");
    b.textContent = k;
    b.onclick = () => { ui.filterKind = k; renderAll(); };
    filters.appendChild(b);
  }
  if (ui.filterMember) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip active";
    b.textContent = "@" + ui.filterMember + " ×";
    b.onclick = () => { ui.filterMember = null; renderAll(); };
    filters.appendChild(b);
  }
  const inp = document.createElement("input");
  inp.className = "search";
  inp.placeholder = "Filter board...";
  inp.value = ui.query;
  inp.oninput = (ev) => { ui.query = ev.target.value; renderAll(); };
  filters.appendChild(inp);
  card.appendChild(filters);

  const q = ui.query.trim().toLowerCase();
  const posts = snap.board.filter((p) => {
    if (ui.filterKind !== "all" && p.kind !== ui.filterKind) return false;
    if (ui.filterMember) {
      const t = ui.filterMember;
      if (p.from !== t && !p.body.toLowerCase().includes("@" + t)) return false;
    }
    if (q && !p.body.toLowerCase().includes(q) && !p.from.toLowerCase().includes(q)) return false;
    return true;
  });

  const feed = document.createElement("div");
  feed.className = "feed";
  if (posts.length === 0) {
    const em = document.createElement("div");
    em.className = "muted";
    em.textContent = "No matching board activity yet.";
    feed.appendChild(em);
  } else {
    for (const p of posts) {
      const box = document.createElement("div");
      box.className = "post";
      const head = document.createElement("div");
      head.className = "post-head";
      const sq = document.createElement("span");
      sq.className = "mono muted";
      sq.textContent = "#" + p.seq;
      const fr = document.createElement("strong");
      fr.textContent = "@" + p.from;
      const kd = document.createElement("span");
      kd.className = "kind";
      kd.textContent = p.kind;
      const tm = document.createElement("span");
      tm.className = "mono muted";
      tm.style.marginLeft = "auto";
      tm.textContent = (p.at || "").slice(11, 19);
      head.append(sq, fr, kd, tm);
      const bd = document.createElement("div");
      bd.className = "post-body";
      appendMentions(bd, p.body);
      box.append(head, bd);
      feed.appendChild(box);
    }
  }
  card.appendChild(feed);
  main.appendChild(card);
}

async function loadArtifact(relPath) {
  ui.artifact = relPath;
  ui.artifactText = "Loading...";
  renderAll();
  try {
    const res = await fetch("/api/artifact?path=" + encodeURIComponent(relPath), { cache: "no-store" });
    ui.artifactText = res.ok ? await res.text() : "Failed to load (" + res.status + ")";
  } catch (err) {
    ui.artifactText = "Error: " + err.message;
  }
  renderAll();
}

function renderArtifacts(snap, main) {
  const card = document.createElement("div");
  card.className = "card";
  const lbl = document.createElement("div");
  lbl.className = "label";
  lbl.textContent = "Brain Artifacts (" + snap.artifacts.length + ")";
  card.appendChild(lbl);
  if (snap.artifacts.length === 0) {
    const em = document.createElement("div");
    em.className = "muted";
    em.textContent = "No markdown/JSON artifacts written yet.";
    card.appendChild(em);
    main.appendChild(card);
    return;
  }
  if (!ui.artifact) {
    loadArtifact(snap.artifacts[0].relPath);
    return;
  }
  const list = document.createElement("div");
  list.className = "art-list";
  for (const a of snap.artifacts) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "chip" + (ui.artifact === a.relPath ? " active" : "");
    b.textContent = a.relPath;
    b.onclick = () => loadArtifact(a.relPath);
    list.appendChild(b);
  }
  const pre = document.createElement("pre");
  pre.className = "art-view";
  pre.textContent = ui.artifactText;
  card.append(list, pre);
  main.appendChild(card);
}

function renderAll() {
  const snap = ui.snap;
  if (!snap) return;
  el("title").textContent = snap.title;
  el("cid").textContent = snap.conversationId.slice(0, 8);

  const counts = { working: 0, waiting: 0, killed: 0 };
  for (const m of snap.roster) if (counts[m.state] !== undefined) counts[m.state]++;
  const countsEl = el("counts");
  countsEl.replaceChildren();
  for (const [k, v] of [["working", counts.working], ["waiting", counts.waiting], ["killed", counts.killed], ["shots", snap.screenshots.length]]) {
    const p = document.createElement("span");
    p.className = "pill";
    p.textContent = k + " " + v;
    countsEl.appendChild(p);
  }

  renderTabs(snap);
  renderRoster(snap);
  const main = el("main");
  main.replaceChildren();
  if (ui.tab === "overview") renderOverview(snap, main);
  else if (ui.tab === "board") renderBoard(snap, main);
  else renderArtifacts(snap, main);
}

async function poll() {
  try {
    const res = await fetch("/api/state", { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    el("dot").classList.remove("err");
    ui.snap = await res.json();
    renderAll();
  } catch {
    el("dot").classList.add("err");
  }
}

poll();
setInterval(() => { if (document.visibilityState === "visible") poll(); }, 1500);
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") poll(); });
</script>
</body>
</html>
`;
}

export function createAgyPanelServer(brainDir) {
  const absBrain = path.resolve(brainDir);
  if (!fs.existsSync(absBrain)) {
    throw new Error(`brain directory not found: ${absBrain}`);
  }
  const html = livePaneHtml(path.basename(absBrain));

  return http.createServer((req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      res.end("ok\n");
      return;
    }
    if (req.method === "GET" && url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      res.end(html);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/state") {
      try {
        const snap = readAgySwarmSnapshot(absBrain);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
        res.end(JSON.stringify(snap));
      } catch (err) {
        res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }
    if (req.method === "GET" && url.pathname === "/asset") {
      const rel = url.searchParams.get("path") || "";
      const safe = resolveSafeChild(absBrain, rel);
      const mime = safe ? IMAGE_MIME.get(path.extname(safe).toLowerCase()) : null;
      if (!safe || !mime) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found\n");
        return;
      }
      res.writeHead(200, { "content-type": mime, "cache-control": "no-store" });
      fs.createReadStream(safe).pipe(res);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/artifact") {
      const rel = url.searchParams.get("path") || "";
      const safe = resolveSafeChild(absBrain, rel);
      const ext = safe ? path.extname(safe).toLowerCase() : "";
      if (!safe || ![".md", ".json", ".txt"].includes(ext) || rel.includes(".system_generated")) {
        res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
        res.end("not found\n");
        return;
      }
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      fs.createReadStream(safe).pipe(res);
      return;
    }
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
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
    process.stdout.write(`AGY Native Swarm -> T3 Preview Pane Bridge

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
        process.stdout.write(`${JSON.stringify({ port: boundPort, url: `http://127.0.0.1:${boundPort}/`, pid: process.pid })}\n`);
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
