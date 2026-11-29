---
name: agy-swarm-t3-pane
description: >
  Bridge Antigravity's native `/swarm` Overview, Roster, Shared Board, Artifacts,
  and Screenshot Timeline into T3 Code's Preview side pane (`preview_open`).
  Activate ONLY inside T3 Code when starting or coordinating a native Antigravity
  `/swarm` session (where Antigravity's IDE Swarm UI pane is not rendered).
---

# AGY Native Swarm → T3 Code Preview Pane Bridge

When running Antigravity's native `/swarm` inside **T3 Code** (via `antigravity-acp`), Antigravity's desktop Swarm UI pane is not rendered by T3 Code. Always launch this lightweight local bridge so the user gets the live AGY Swarm Pane (Overview: Goal, Work Groups, Screenshot Timeline + live Roster + Shared Board + Artifacts) inside T3 Code's Preview side panel.

## Procedure (Coordinator in T3 Code `/swarm`)

1. **Follow `swarm_pane` as usual** (write the swarm's Overview artifact and screenshots inside your Artifact Directory `<brainDir>`, and use the native `swarm` tool normally for `title`, `add`, `status`, `model`, `kill`).
2. **Start the local pane server** in the background (daemon command), passing your exact `Artifact Directory Path` from `<user_information>`:
   ```sh
   node "$HOME/.gemini/config/skills/agy-swarm-t3-pane/scripts/agy-swarm-panel.mjs" \
     serve --brain "<Artifact Directory Path>" --port 0 --json
   ```
   Wait briefly for its `PORT` (from stdout JSON or `<Artifact Directory Path>/scratch/.agy-swarm-panel.port`).
3. **Open in T3 Code's Preview side pane** (via `tool_search`/`tool_call` if `preview_open` is deferred):
   ```json
   {
     "target": { "kind": "environment-port", "port": <PORT> },
     "open": true
   }
   ```
   - The pane serves the authentic `swarm_board` UI (Overview + Narrator + Board + Channels + Members + Graph/Hive + Replay + GIF Export + Raw) and auto-refreshes every 1.5s directly from `<brainDir>/.system_generated/swarm/` (`members.json`, `board.jsonl`, `plan.json`, `view.json`, `view.html`) and member transcripts.
   - Opening the pane before adding the first worker is safe: it shows the empty state and snaps into the live swarm as soon as `members.json` appears.
   - If the user explicitly asks for no panel, skip steps 2–3.
   - If `preview_open` is unavailable/unsupported in the current client, log the `http://127.0.0.1:<port>/` URL once and continue without blocking the swarm.
4. **Stop on swarm completion** (when killing the final workers and closing out the swarm):
   ```sh
   node "$HOME/.gemini/config/skills/agy-swarm-t3-pane/scripts/agy-swarm-panel.mjs" \
     stop --brain "<Artifact Directory Path>"
   ```
