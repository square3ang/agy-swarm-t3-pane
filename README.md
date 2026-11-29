# agy-swarm-t3-pane

Bridge Google Antigravity's native `/swarm` UI Pane into [T3 Code](https://github.com/pingdotgg/t3code)'s Preview side pane (`preview_open`).

When Antigravity runs inside T3 Code via ACP (`antigravity-acp`), Antigravity's native Swarm UI Pane is not rendered. This skill runs a zero-dependency local loopback (`127.0.0.1`) viewer that reads `<brainDir>/.system_generated/logs/transcript_full.jsonl` plus Overview artifacts and screenshots in real time and opens it inside T3 Code's Preview panel.

## What It Renders

- **Overview tab**: Swarm title, Goal, Groups of Work (parsed from `swarm_pane` Markdown/JSON artifacts or synthesized from the roster), and **Screenshot Timeline** with click-to-zoom lightbox.
- **Live Roster**: Every member added via `swarm` (`title`, `add` including sharded `tasks`/`n`, `status`, `model`, `kill`), live state badges (`working`, `waiting`, `stopped`, `killed`), pinned model, workspace mode (`inherit`/`share`/`branch`), and `fork` lineage.
- **Shared Board tab**: Public briefs, lifecycle events, and board messages with `@mention` highlighting, member click-to-filter, event kind filters, and live search.
- **Artifacts tab**: Live viewer for `.md`/`.json`/`.txt` files written in the conversation's brain directory.

> Note: This is a read-only live monitor. Swarm control actions (`add`, `model`, `kill`, board replies) continue through the native `/swarm` chat session.

## Install

1. Clone into Antigravity's global skills directory (automatically symlinked into T3 Code's Antigravity config):

   ```sh
   git clone https://github.com/square3ang/agy-swarm-t3-pane.git ~/.gemini/config/skills/agy-swarm-t3-pane
   ```

2. (Optional) Add a 1-line auto-trigger to `~/.gemini/config/GEMINI.md` so the pane opens automatically whenever you start `/swarm` in T3 Code:

   ```markdown
   In T3 Code, whenever starting a native `/swarm`, load the `agy-swarm-t3-pane` skill (`~/.gemini/config/skills/agy-swarm-t3-pane/SKILL.md`) and open its live Swarm Pane via `preview_open` unless the user opts out.
   ```

## CLI Usage

```sh
# Start loopback panel server for an Antigravity conversation brain directory
node scripts/agy-swarm-panel.mjs serve --brain "<Artifact Directory Path>" --port 0 --json

# Stop the running panel server
node scripts/agy-swarm-panel.mjs stop --brain "<Artifact Directory Path>"

# Print parsed JSON snapshot once
node scripts/agy-swarm-panel.mjs snapshot --brain "<Artifact Directory Path>"
```

## Requirements & Tests

- Node.js 20+ (zero npm dependencies)

```sh
npm test
# or
node --test scripts/*.test.mjs
```

## License

MIT
