# agy-swarm-t3-pane

Bridge Google Antigravity's native `/swarm` UI (`swarm_board`) into [T3 Code](https://github.com/pingdotgg/t3code)'s Preview side pane (`preview_open`).

When Antigravity runs inside T3 Code via ACP (`antigravity-acp`), Antigravity's desktop Swarm UI pane is not rendered. This skill serves the **authentic `swarm_board` frontend** (ported from [opencode-swarm](https://github.com/aankekek/opencode-swarm) / Antigravity's `swarm_board` sidecar) over a zero-dependency local loopback (`127.0.0.1`) Node server reading `<appData>/brain/<conv>/.system_generated/swarm/` and member transcripts in real time.

## What It Renders

- **Overview tab**: Coordinator `plan.json` Overview (Goal, work groups, task cards), Narrator `view.json` / sandboxed `view.html`, system attention alerts (errors, quota, stuck >10m), and Progress Reel (`Screenshot:` frames via `/api/frame`).
- **Board tab**: Minimal chat feed with `@mention` highlighting, clickable `#<seq>` citations, channel tabs, search, From/To/Channel filters, Follow autoscroll, and Jump to latest.
- **Members tab**: Live `working` / `waiting` / `killed` status (judged from member `transcript.jsonl`), step counts, live tool/thinking activity line, unread counts, models, and role badges.
- **Graph tab**: Interactive **Hive** thread-cell view, **@mention** graph, timeline **Replay** scrubber (play/pause, speed, pacing), and **Export GIF**.
- **Raw tab**: Live `members.json`, `board.jsonl`, and `view.json` with one-click copy.

> Note: Read-only live pane. Control actions (`add`, `model`, `kill`, board replies) continue through the native `/swarm` conversation.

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
# Start loopback swarm_board server for an Antigravity conversation brain directory
node scripts/agy-swarm-panel.mjs serve --brain "<Artifact Directory Path>" --port 0 --json

# Stop the running panel server
node scripts/agy-swarm-panel.mjs stop --brain "<Artifact Directory Path>"

# Print /api/swarm JSON snapshot once
node scripts/agy-swarm-panel.mjs snapshot --brain "<Artifact Directory Path>"
```

## Requirements & Tests

- Node.js 20+ (zero npm dependencies)

```sh
npm test
```

## Credits

Frontend `assets/swarm_board/` and channel/snapshot protocol adapted from [opencode-swarm](https://github.com/aankekek/opencode-swarm) / Antigravity's `swarm_board` sidecar.

## License

MIT
