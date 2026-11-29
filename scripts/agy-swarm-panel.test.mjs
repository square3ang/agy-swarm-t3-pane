import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { parseTranscript, readAgySwarmSnapshot, stopAgyPanel } from "./agy-swarm-panel.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "agy-swarm-panel.mjs");

// Minimal valid 1x1 PNG
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function makeFakeBrain() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-swarm-pane-test-"));
  fs.mkdirSync(path.join(dir, ".system_generated", "logs"), { recursive: true });
  fs.mkdirSync(path.join(dir, "screenshots"), { recursive: true });
  fs.writeFileSync(path.join(dir, "screenshots", "01-home.png"), TINY_PNG);
  fs.writeFileSync(
    path.join(dir, "swarm_overview.md"),
    [
      "# Auth Migration Swarm",
      "",
      "## Goal",
      "Migrate session cookies to OAuth2 PKCE without downtime.",
      "",
      "## Groups",
      "### Backend API [working]",
      "- [x] Design token schema @backend-1",
      "- [ ] Wire refresh endpoint @backend-2",
      "",
      "### QA & Verification [done]",
      "- [x] Run regression suite @qa",
      "",
      "## Screenshots",
      "![Login screen after PKCE](screenshots/01-home.png)",
    ].join("\n"),
  );

  const lines = [
    JSON.stringify({
      step_index: 0,
      type: "USER_INPUT",
      created_at: "2026-11-29T12:00:00Z",
      content: "/swarm Migrate auth to PKCE",
    }),
    JSON.stringify({
      step_index: 1,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-29T12:00:02Z",
      model: "gemini-4-neon",
      tool_calls: [
        { name: "swarm", args: { action: '"title"', title: '"Auth Migration"' } },
        {
          name: "swarm",
          args: {
            action: '"add"',
            name: '"backend"',
            workspace: '"share"',
            tasks: '["Schema", "Refresh endpoint"]',
            brief: '"Implement PKCE backend"',
          },
        },
        {
          name: "swarm",
          args: { action: '"add"', name: '"qa"', workspace: '"inherit"', model: '"flash"', brief: '"Verify auth"' },
        },
      ],
    }),
    JSON.stringify({ step_index: 2, type: "GENERIC", created_at: "2026-11-29T12:00:03Z", content: "ok" }),
    JSON.stringify({ step_index: 3, type: "GENERIC", created_at: "2026-11-29T12:00:03Z", content: "ok" }),
    JSON.stringify({ step_index: 4, type: "GENERIC", created_at: "2026-11-29T12:00:03Z", content: "ok" }),
    JSON.stringify({
      step_index: 5,
      type: "PLANNER_RESPONSE",
      created_at: "2026-11-29T12:01:00Z",
      tool_calls: [
        { name: "swarm", args: { action: '"status"' } },
        { name: "swarm", args: { action: '"model"', name: '"qa"', model: '"pro"' } },
        { name: "swarm", args: { action: '"kill"', name: '"backend-1"' } },
      ],
    }),
    JSON.stringify({
      step_index: 6,
      type: "GENERIC",
      created_at: "2026-11-29T12:01:01Z",
      content: "backend-1 | gemini-4-neon | waiting\nbackend-2 | gemini-4-neon | working\nqa | flash | waiting",
    }),
    JSON.stringify({ step_index: 7, type: "GENERIC", created_at: "2026-11-29T12:01:01Z", content: "ok" }),
    JSON.stringify({ step_index: 8, type: "GENERIC", created_at: "2026-11-29T12:01:01Z", content: "ok" }),
  ];
  fs.writeFileSync(path.join(dir, ".system_generated", "logs", "transcript_full.jsonl"), `${lines.join("\n")}\n`);
  return dir;
}

test("parseTranscript decodes sharded add, status updates, model swap, and kill", () => {
  const dir = makeFakeBrain();
  try {
    const snap = readAgySwarmSnapshot(dir);
    assert.equal(snap.title, "Auth Migration");
    assert.match(snap.goal, /OAuth2 PKCE/);
    assert.equal(snap.groups.length, 2);
    assert.equal(snap.groups[1].status, "done");
    assert.equal(snap.screenshots.length, 1);
    assert.equal(snap.screenshots[0].caption, "Login screen after PKCE");

    const byName = Object.fromEntries(snap.roster.map((m) => [m.name, m]));
    assert.equal(byName["backend-1"].state, "killed");
    assert.equal(byName["backend-2"].state, "working");
    assert.equal(byName["backend-2"].workspace, "share");
    assert.equal(byName.qa.model, "pro");
    assert.equal(byName.qa.state, "working");
    assert.ok(snap.board.length >= 6);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("HTTP server serves UI, state, safe screenshots/artifacts, and blocks path traversal", async () => {
  const dir = makeFakeBrain();
  let child;
  try {
    const started = await new Promise((resolve, reject) => {
      child = spawn(process.execPath, [SCRIPT, "serve", "--brain", dir, "--port", "0", "--json"], {
        stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "";
      let err = "";
      const t = setTimeout(() => reject(new Error(`timeout: ${err}`)), 5000);
      child.stdout.on("data", (c) => {
        out += c.toString("utf8");
        const nl = out.indexOf("\n");
        if (nl !== -1) {
          clearTimeout(t);
          resolve(JSON.parse(out.slice(0, nl)));
        }
      });
      child.stderr.on("data", (c) => (err += c.toString("utf8")));
    });

    const base = started.url.replace(/\/$/, "");
    const htmlRes = await fetch(`${base}/`);
    assert.equal(htmlRes.status, 200);
    assert.match(await htmlRes.text(), /AGY Swarm Pane/);

    const stRes = await fetch(`${base}/api/state`);
    assert.equal(stRes.status, 200);
    const snap = await stRes.json();
    assert.equal(snap.title, "Auth Migration");

    // Valid screenshot
    const imgRes = await fetch(`${base}/asset?path=${encodeURIComponent("screenshots/01-home.png")}`);
    assert.equal(imgRes.status, 200);
    assert.equal(imgRes.headers.get("content-type"), "image/png");

    // Valid artifact
    const artRes = await fetch(`${base}/api/artifact?path=${encodeURIComponent("swarm_overview.md")}`);
    assert.equal(artRes.status, 200);
    assert.match(await artRes.text(), /Auth Migration Swarm/);

    // Blocks traversal and system logs
    const trav1 = await fetch(`${base}/asset?path=${encodeURIComponent("../../etc/passwd")}`);
    assert.equal(trav1.status, 404);
    const trav2 = await fetch(`${base}/api/artifact?path=${encodeURIComponent(".system_generated/logs/transcript.jsonl")}`);
    assert.equal(trav2.status, 404);

    // stopAgyPanel terminates cleanly
    const exited = new Promise((res) => child.once("exit", res));
    assert.equal(stopAgyPanel(dir), true);
    await exited;
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("parseTranscript tolerates partial/corrupt JSONL lines gracefully", () => {
  const res = parseTranscript('{"type":"USER_INPUT","content":"/swarm hello"}\n{broken json');
  assert.equal(res.inferredGoal, "hello");
});
