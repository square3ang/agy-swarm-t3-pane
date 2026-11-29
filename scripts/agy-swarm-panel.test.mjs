import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { readAgySwarmSnapshot, stopAgyPanel } from "./agy-swarm-panel.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(__dirname, "agy-swarm-panel.mjs");

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function makeFakeAppData() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agy-swarm-board-test-"));
  const coordId = "aaaa1111-2222-3333-4444-555566667777";
  const workerId = "bbbb1111-2222-3333-4444-555566667777";
  const brainRoot = path.join(root, "brain");
  const coordDir = path.join(brainRoot, coordId);
  const swarmDir = path.join(coordDir, ".system_generated", "swarm");
  const workerLogDir = path.join(brainRoot, workerId, ".system_generated", "logs");
  fs.mkdirSync(swarmDir, { recursive: true });
  fs.mkdirSync(workerLogDir, { recursive: true });

  const shotPath = path.join(coordDir, "01-home.png");
  fs.writeFileSync(shotPath, TINY_PNG);

  fs.writeFileSync(
    path.join(swarmDir, "members.json"),
    JSON.stringify({
      title: "Auth Migration",
      members: {
        coordinator: {
          conversation_id: coordId,
          role: "coordinator",
          model: "gemini-4-neon",
          wake_mode: "mentions",
          last_read_seq: 2,
          killed: false,
        },
        backend: {
          conversation_id: workerId,
          role: "worker",
          model: "gemini-4-neon",
          workspace_mode: "share",
          wake_mode: "working",
          last_read_seq: 1,
          killed: false,
        },
      },
    }),
  );

  fs.writeFileSync(
    path.join(swarmDir, "plan.json"),
    JSON.stringify({
      goal: "Migrate session auth to OAuth2 PKCE",
      threads: [{ id: "t0", title: "Backend", tasks: ["backend"] }],
      tasks: { backend: "Implement PKCE token endpoints" },
    }),
  );

  fs.writeFileSync(
    path.join(swarmDir, "board.jsonl"),
    [
      JSON.stringify({ seq: 1, agent: "coordinator", text: "@backend Own PKCE routes.", time: "2026-11-29 12:00:00" }),
      JSON.stringify({
        seq: 2,
        agent: "backend",
        text: `@coordinator Done!\nScreenshot: ${shotPath} | Login screen after PKCE`,
        time: "2026-11-29 12:01:00",
      }),
    ].join("\n") + "\n",
  );

  // Worker transcript mid-turn -> working with live tool activity
  fs.writeFileSync(
    path.join(workerLogDir, "transcript.jsonl"),
    JSON.stringify({
      step_index: 3,
      type: "PLANNER_RESPONSE",
      tool_calls: [{ name: "run_command", args: { toolSummary: '"Unit test execution"' } }],
    }) + "\n",
  );

  return { root, coordDir, shotPath, coordId, workerId };
}

test("readAgySwarmSnapshot reads native .system_generated/swarm + transcripts + frames", () => {
  const { root, coordDir, shotPath } = makeFakeAppData();
  try {
    const snap = readAgySwarmSnapshot(coordDir);
    assert.equal(snap.title, "Auth Migration");
    assert.equal(snap.head, 2);
    assert.equal(snap.builtinOverview, true);
    assert.equal(snap.graphTab, true);
    assert.equal(snap.rawTab, true);
    assert.equal(snap.plan.goal, "Migrate session auth to OAuth2 PKCE");
    assert.equal(snap.frames.length, 1);
    assert.equal(snap.frames[0].path, shotPath);
    assert.equal(snap.edges.length, 2);

    const backend = snap.members.find((m) => m.name === "backend");
    assert.equal(backend.status, "working");
    assert.equal(backend.activity, "Unit test execution");
    assert.equal(backend.steps, 4);
    assert.equal(backend.unread, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("HTTP server serves authentic swarm_board assets, /preload.js, /api/swarm etag, and safe /api/frame", async () => {
  const { root, coordDir, shotPath } = makeFakeAppData();
  let child;
  try {
    const started = await new Promise((resolve, reject) => {
      child = spawn(process.execPath, [SCRIPT, "serve", "--brain", coordDir, "--port", "0", "--json"], {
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
    // Authentic swarm_board assets
    for (const [p, re] of [
      ["/", /swarm-board/],
      ["/preload.js", /window\.sidecar/],
      ["/app.js", /\/api\/swarm/],
      ["/hive.js", /SwarmHive/],
      ["/styles.css", /--background/],
      ["/narrator_bootstrap.js", /narrator/],
    ]) {
      const r = await fetch(`${base}${p}`);
      assert.equal(r.status, 200, `expected 200 for ${p}`);
      assert.match(await r.text(), re);
    }

    // /api/swarm + etag unchanged
    const r1 = await fetch(`${base}/api/swarm`);
    assert.equal(r1.status, 200);
    const snap = await r1.json();
    assert.equal(snap.title, "Auth Migration");
    const r2 = await fetch(`${base}/api/swarm?etag=${encodeURIComponent(snap.etag)}`);
    const unchanged = await r2.json();
    assert.equal(unchanged.unchanged, true);

    // /api/frame allows listed brain screenshot and blocks unlisted/traversal paths
    const f1 = await fetch(`${base}/api/frame?path=${encodeURIComponent(shotPath)}`);
    assert.equal(f1.status, 200);
    assert.equal(f1.headers.get("content-type"), "image/png");
    const fBad = await fetch(`${base}/api/frame?path=${encodeURIComponent("/etc/passwd")}`);
    assert.equal(fBad.status, 404);

    // stopAgyPanel terminates cleanly
    const exited = new Promise((res) => child.once("exit", res));
    assert.equal(stopAgyPanel(coordDir), true);
    await exited;
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("empty brain dir without swarm returns swarm: null cleanly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-empty-brain-"));
  try {
    const snap = readAgySwarmSnapshot(dir);
    assert.equal(snap.swarm, null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
