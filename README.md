<div align="center">

# agy-telegram-bot

**A zero-dependency, fail-closed Node.js Telegram bridge for securely prompting the Antigravity CLI (`agy`) in headless mode with automatic conversation continuation.**

[![Language](https://img.shields.io/badge/Language-JavaScript-F7DF1E?style=flat-square&logo=javascript&logoColor=black)](https://developer.mozilla.org/en-US/docs/Web/JavaScript)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow?style=flat-square)](LICENSE)

</div>

---

## Overview

`agy-telegram-bot` connects a private Telegram chat to the local **Antigravity CLI (`agy`)** using single-prompt headless execution (`agy -p <prompt> --output-format json`). It communicates strictly via outbound Telegram Bot API long-polling (`getUpdates`), persists per-chat workspace/mode/model/conversation state in `data/state.json`, and keeps a redacted audit trail in `data/audit.jsonl`.

It is intended for **single-user personal self-hosting** (linking your own Telegram account to your local `agy` CLI) and should not be operated as a shared multi-user relay service.

---

## Features

- **Zero Third-Party Dependencies:** Built exclusively on Node.js built-in modules (`fetch`, `node:child_process`, `node:crypto`, `node:fs`, `node:path`) with no external `npm` runtime dependencies.
- **No Inbound Ports:** Uses outbound Telegram long-polling (`getUpdates`), so nothing listens on localhost or the public network.
- **Fail-Closed Private Allowlist:** Refuses to start if `ALLOWED_TELEGRAM_USER_IDS` is empty; silently ignores and audit-logs group/channel messages, bot senders, and non-allowlisted users.
- **Automatic Conversation Continuation:** Captures `conversation_id` from `agy` JSON output and resumes the active session with `--conversation` until `/new` or a `/workspace` switch.
- **Child Environment Isolation:** Strips `TELEGRAM_BOT_TOKEN`, `BOT_UNLOCK_PIN`, `ALLOWED_TELEGRAM_USER_IDS`, `TELEGRAM_API_BASE`, and all `TELEGRAM_*` variables before spawning `agy` with `shell: false`.
- **Secret Redaction:** Scrubs bot tokens, PINs, `/bot<token>` API URLs, and `Authorization: Bearer` headers from Telegram replies, errors, and audit logs.
- **Least-Privilege Defaults:** Disables unattended writes (`ALLOW_UNATTENDED_WRITES=false`), restricts `/mode` switching (`AGY_ALLOWED_MODES=default,plan`), and constrains `/workspace` switching to pre-approved directories (`ALLOWED_WORKSPACES`).
- **Optional `scrypt` PIN Lock:** Supports `/unlock <pin>` and `/lock`, best-effort deletion of PIN messages from Telegram history, idle auto-lock, and brute-force lockouts.
- **Execution & Output Guardrails:** Enforces sliding-window per-user rate limits, per-prompt execution timeouts, `AbortSignal` cancellation via `/cancel`, captured byte caps, and UTF-16/code-fence-safe Telegram message splitting.

---

## Tech Stack

- **Language:** JavaScript (ECMAScript Modules)
- **Runtime:** Node.js 20+ (built-in `fetch`, `node:crypto`, `node:child_process`, `node:fs`, `node:path`)
- **CLI Integration:** Antigravity CLI (`agy`) headless print mode
- **Testing:** Built-in `node:test` and `node:assert/strict`

---

## Getting Started

### Prerequisites

- **Node.js 20+**
- **Antigravity CLI (`agy`)** installed and authenticated on the host machine
- A **Telegram bot token** created via [@BotFather](https://t.me/BotFather) (`/newbot`)

### Installation & Configuration

1. **Clone the repository:**

```bash
git clone https://github.com/aryanisran/agy-telegram-bot.git
cd agy-telegram-bot
```

2. **Create `.env` from the template and set `TELEGRAM_BOT_TOKEN`:**

```bash
cp .env.example .env
```

```powershell
Copy-Item .env.example .env
```

3. **Discover and allowlist your numeric Telegram user ID:**

```bash
npm run whoami
```

Send the printed `/start <code>` message to your bot in a private Telegram chat, then copy the output `ALLOWED_TELEGRAM_USER_IDS=<your-id>` line into `.env`.

4. **(Optional) Generate a salted `scrypt` PIN lock:**

```bash
node src/index.js --hash-pin YOUR_PIN
```

Paste the printed `BOT_UNLOCK_PIN=scrypt:...` line into `.env`.

5. **Validate configuration and start the bot:**

```bash
npm run check
npm start
```

---

## Telegram Commands

| Command | Description |
| :--- | :--- |
| `<any text>` | Prompts `agy` in one turn and resumes the active conversation |
| `/start`, `/help` | Shows available commands and current PIN lock status |
| `/new` | Clears the active `conversationId` to start a fresh conversation |
| `/status` | Shows active workspace, mode, model, conversation ID, and run state |
| `/cancel` | Cancels the currently running prompt |
| `/workspace [name]` | Lists or switches between directories in `ALLOWED_WORKSPACES` |
| `/mode [name]` | Views or switches the active mode within `AGY_ALLOWED_MODES` |
| `/model [name\|default]` | Views, sets, or resets the active model |
| `/lock` | Locks the session immediately (when `BOT_UNLOCK_PIN` is set) |
| `/unlock <pin>` | Unlocks the session and deletes your PIN message from chat history |

---

## Configuration Reference

| Variable | Default | Description |
| :--- | :--- | :--- |
| `TELEGRAM_BOT_TOKEN` | Required | Bot token from `@BotFather` |
| `ALLOWED_TELEGRAM_USER_IDS` | Required | Comma-separated numeric Telegram user IDs allowed to DM the bot |
| `AGY_WORKDIR` | Current directory | Default working directory passed to `agy` |
| `ALLOWED_WORKSPACES` | Empty (`default` only) | Semicolon-separated `name=path` allowlist for `/workspace` switching |
| `AGY_BIN` | Auto-detected | Explicit path to the `agy` binary (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows, else `agy`) |
| `AGY_DEFAULT_MODEL` | CLI default | Default model passed via `--model` |
| `AGY_DEFAULT_MODE` | `default` | Initial mode (`default`, `plan`, `accept-edits`, or `auto`; must appear in `AGY_ALLOWED_MODES`) |
| `AGY_ALLOWED_MODES` | `default,plan` | Comma-separated modes allowed for `/mode` switching |
| `ALLOW_UNATTENDED_WRITES` | `false` | Passes `--dangerously-skip-permissions` to `agy` only when `true` |
| `AGY_DISABLE_SLASH_COMMANDS` | `false` | Passes `--disable-slash-commands` to `agy` when `true` |
| `AGY_TIMEOUT_SECONDS` | `300` | Per-prompt execution timeout in seconds (`10`–`1800`) |
| `MAX_OUTPUT_BYTES` | `1048576` | Maximum combined stdout/stderr bytes captured before terminating (`4096`–`52428800`) |
| `RATE_LIMIT_MAX_REQUESTS` | `10` | Maximum prompts per user within the rate-limit window (`1`–`1000`) |
| `RATE_LIMIT_WINDOW_SECONDS` | `60` | Sliding-window duration in seconds (`1`–`86400`) |
| `BOT_UNLOCK_PIN` | Disabled | Optional PIN lock (plaintext or `scrypt:<saltHex>:<hashHex>` hash) |
| `IDLE_LOCK_MINUTES` | `30` | Minutes of inactivity before an unlocked session auto-locks (`1`–`10080`) |
| `PIN_MAX_ATTEMPTS` | `5` | Failed `/unlock` attempts before temporary lockout (`1`–`100`) |
| `PIN_LOCKOUT_SECONDS` | `300` | Lockout duration in seconds after exceeding `PIN_MAX_ATTEMPTS` (`1`–`86400`) |
| `DATA_DIR` | `./data` | Directory for persisted `state.json` and redacted `audit.jsonl` |
| `TELEGRAM_API_BASE` | `https://api.telegram.org` | Telegram Bot API base URL (`http:` or `https:`) |

---

## Security Model & Hardening

- Keep `ALLOWED_TELEGRAM_USER_IDS` scoped to your own Telegram user ID for personal self-hosting rather than sharing access across multiple users.
- Keep `ALLOW_UNATTENDED_WRITES=false` unless you explicitly accept autonomous file edits and command execution without interactive confirmation.
- Keep `AGY_ALLOWED_MODES=default,plan` if you only want read-only exploration and planning from Telegram.
- Always store `BOT_UNLOCK_PIN` as a `scrypt:` hash generated with `node src/index.js --hash-pin <pin>` instead of plaintext.
- Review `data/audit.jsonl` for unauthorized access attempts, lockouts, rate-limit events, and prompt completions.
- Never commit `.env` or `data/` (`state.json`, `audit.jsonl`) — both are excluded in `.gitignore`.

---

## Running Tests

Run the unit and end-to-end test suite using Node's built-in test runner:

```bash
npm test
```

---

## Project Structure

```text
agy-telegram-bot/
├── src/
│   ├── agy.js              # Binary resolution, safe arg builder, JSON parser, process runner
│   ├── bot.js              # Telegram update/command orchestration and prompt lifecycle
│   ├── env.js              # .env parser and fail-closed configuration validation
│   ├── index.js            # CLI entry point (--whoami, --check, --hash-pin, start)
│   ├── security.js         # Allowlist auth, rate limiter, scrypt PIN lock, redactor, audit log
│   ├── state.js            # Atomic JSON-backed per-chat session store
│   └── telegram.js         # Zero-dependency Telegram Bot API client and message splitter
├── test/
│   ├── agy.test.js         # Arg builder, output parsing, env stripping, timeout/cap tests
│   ├── bot.test.js         # End-to-end bot flow, PIN lock, workspace/mode, /cancel tests
│   ├── security.test.js    # Config validation, auth, rate limit, PIN lock, redaction tests
│   └── telegram.test.js    # Message chunking, code-fence preservation, API error redaction tests
├── .env.example            # Example environment configuration template
├── .gitignore              # Ignores .env, data/, logs, and OS/editor artifacts
├── LICENSE                 # MIT License
├── package.json            # Package metadata and npm scripts
├── package-lock.json       # Lockfile metadata (zero external dependencies)
└── README.md               # Project documentation
```

---

## License

This project is licensed under the [MIT License](LICENSE).
