# tg-switchboard

**Share one Telegram Bot across multiple local tools, terminals, webhooks, and AI agents without `409 Conflict` polling collisions.**

`tg-switchboard` is a lightweight, zero-dependency Node.js daemon that owns the single Telegram `getUpdates` connection for your bot and routes each **Telegram Forum Topic** (or `/<route>` prefix) to pluggable adapters—plus exposes a local HTTP control & Server-Sent Events (SSE) bus on `127.0.0.1`.

## Architecture

```text
Telegram Bot (@your_bot, single getUpdates poller)
  └── tg-switchboard (1 daemon, ~/.config/tg-switchboard/config.json)
        ├── Topic "Orca Command Center"   ──▶ orca adapter (Orca Unix-socket RPC)
        ├── Topic "Gemini Command Center" ──▶ gemini adapter (optional, gemini-desktop-ctl + Auto-ACC)
        ├── Topic "My Agent"              ──▶ webhook adapter (POST http://127.0.0.1:xxxx)
        ├── Topic "Shell Helper"          ──▶ cli adapter (any local command/script)
        └── Local Bus (127.0.0.1:18790)   ──▶ GET /health, GET /routes, GET /events (SSE), POST /send
```

## Features

- **Single `getUpdates` owner:** Eliminates Telegram `409 Conflict` when sharing one bot across multiple local tools.
- **Topic-first routing:** Each Telegram Forum Topic maps cleanly to one route, so tools never fight over replying to the same message.
- **Explicit override:** Prefix any message with `/<routeId> <message>` from anywhere (e.g. `/orca terminals`).
- **Built-in pluggable adapters:**
  - `webhook` — Forward incoming messages to any local HTTP service and relay JSON/text replies back.
  - `cli` — Pipe incoming messages to any local script or CLI tool via stdin/env and return stdout.
  - `orca` — Control local Orca workspaces, worktrees, and terminals directly over Orca's Unix-socket RPC (`status`, `worktrees`, `terminals`, `use`, `read`, `send`, `exec`).
  - `gemini` — Optional bridge for Gemini Desktop (`gemini-desktop-ctl`) with configurable Auto-ACC allowlist watchdog for all chats flagged "Needs attention" (it opens a flagged chat briefly to read the card, then switches back) and inline Telegram `✅ ACC` / `❌ Tolak` buttons. Each request is one message, deleted as soon as it is settled: tapped, approved by an agent, or answered in Gemini itself. `watchdog.unattendedFiles` lists JSON files with chat titles of jobs that run without their owner: a card there that no rule covers is only logged, and the job's own manager has to give up on it.
- **Checkbox buttons:** A button with `callback_data: "tick:<key>"` and a label like `⬜ Done` flips to `✅ Done` and back on every tap. The ticked keys are kept under `ticks` in the state file.
- **Local HTTP & SSE Bus:** Any local script can send messages (`POST /send`) or subscribe to incoming topic updates (`GET /events?threadId=...`) without touching Telegram API directly.
- **Zero external dependencies:** Pure Node.js 18+ ESM.

## Quick Start

1. Clone the repository:
   ```bash
   git clone https://github.com/himanusia/tg-switchboard.git
   cd tg-switchboard
   ```

2. Create your local config:
   ```bash
   mkdir -p ~/.config/tg-switchboard
   cp config.example.json ~/.config/tg-switchboard/config.json
   ```

3. Set your bot token and chat ID in `~/.config/tg-switchboard/env`:
   ```bash
   TELEGRAM_BOT_TOKEN=your_bot_token
   TELEGRAM_CHAT_ID=-100xxxxxxxxxx
   TELEGRAM_ALLOWED_USERS=123456789
   ```

4. Run tests and start:
   ```bash
   npm test
   npm start
   ```

## Local Bus API

- `GET http://127.0.0.1:18790/health` — Daemon status and active routes.
- `GET http://127.0.0.1:18790/routes` — List configured routes and topic IDs.
- `GET http://127.0.0.1:18790/events?threadId=<id>` — SSE stream of incoming messages/callbacks.
- `POST http://127.0.0.1:18790/send` — Send a message through the shared bot:
  ```bash
  curl -X POST http://127.0.0.1:18790/send \
    -H 'Content-Type: application/json' \
    -d '{"topic":"Orca Command Center","text":"Build finished!"}'
  ```

## macOS LaunchAgent

Copy `launchd/com.tg-switchboard.plist.example` to `~/Library/LaunchAgents/com.tg-switchboard.plist`, update the path, and load it:

```bash
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.tg-switchboard.plist
```

## License

MIT
