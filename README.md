# Everything AI

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20(partial)-0078D6)](#platform-support)
[![PRs Welcome](https://img.shields.io/badge/PRs-welcome-brightgreen.svg)](#license)

**On-demand AI co-pilot that turns your PC into a pocket-controlled home server (PWA + Live Voice + Screen/Cursor Control + SQLite FTS5) — start or kill anytime in 1 click.**

> **No VPS. No port forwarding. No 24/7 fan noise.** Launch with `start.bat` when you need it, shut everything down cleanly with `stop.bat` when you want to game.

---

## Architecture

```mermaid
flowchart LR
    Phone["📱 Phone PWA / Live Voice"] <-->|WebSocket + HTTPS| Tunnel["☁️ Cloudflare Quick Tunnel"]
    Tunnel <-->|localhost:3333| Server["⚡ Everything AI (Node.js)"]
    Server --> AI["🧠 BYOK LLM (OpenAI / Ollama / ZephRouter / agy CLI)"]
    Server --> Voice["🎙️ Gemini Live Audio (/ws-live) & edge-tts"]
    Server --> DeskDive["🖱️ DeskDive MCP (Screen Vision + OS Cursor)"]
    Server --> Memory["🕰️ SQLite + FTS5 Time-Machine"]
    Server --> Extras["🔌 Optional: WhatsApp (Baileys) · Gmail · YouTube Upload"]
```

---

## Key Features

- **Mobile-First PWA + Cloudflare Quick Tunnel**: Control your Windows PC from your phone browser with PIN authentication and real-time WebSocket progress streaming.
- **Bring Your Own Key (BYOK) & Multi-Backend Routing**:
  - **OpenAI-Compatible APIs**: Works with OpenAI, OpenRouter, DeepSeek, ZephRouter, or local **Ollama** endpoints (`DEEPSEEK_BASE_URL` + `DEEPSEEK_API_KEY`). Automatic model failover on `503`/`429`.
  - **Antigravity CLI Bridge (`agy`)**: Optional bridge to invoke local `agy` CLI sessions when configured.
  - **Live Voice (`/ws-live`)**: Real-time two-way audio conversation powered by Gemini Live WebSocket (`GEMINI_API_KEY`) with tool execution.
- **OS-Level Screen Vision & Cursor Control (`DeskDive MCP`)**:
  - Uses [DeskDive](https://lymvista.github.io/DeskDive/) over stdio JSON-RPC (`deskdive_observe`, `deskdive_act`, `deskdive_stop`) to see your screen, move the cursor, click, scroll, type, and fill forms.
- **YouTube Auto-Upload Workflow (`youtube_helper.js`)**:
  - Point to your ready-to-upload folder (`UPLOAD_READY_DIR`, default `~/Downloads/siap-upload`). Extracts keyframes with `ffmpeg`, generates a fitting title, description, and hashtags via Vision, opens YouTube Studio in your configured Chrome profile (`CHROME_PROFILE_DIR`), and drives the upload modal via DeskDive.
- **Time-Machine Memory (SQLite + FTS5)**:
  - Instant zero-token full-text search across past PWA chats and synced messages (`memory_db.js`, `time_machine.js`).
- **Optional Integrations**:
  - WhatsApp bridge (`@whiskeysockets/baileys`) — *unofficial Web client; use at your own risk*.
  - Gmail read/send (`imapflow` + `nodemailer`).
  - Neural TTS (`edge-tts` via `tts_male.py`).

---

## Prerequisites

- **Node.js** `>= 22` (uses built-in `node:sqlite`)
- **Python 3.10+** with `edge-tts` (`pip install edge-tts`) for voice replies, and `mss` + `pillow` for `remote_agent.py`
- **FFmpeg** (`ffmpeg` & `ffprobe` in PATH) for video frame analysis
- **Cloudflared** (`cloudflared` in PATH or project root) for public mobile access
- **DeskDive** (`deskdive.exe`) for OS cursor/screen automation: https://lymvista.github.io/DeskDive/

---

## Quick Start

```bash
git clone https://github.com/kudaterbang99/everythingAI.git
cd everythingAI
npm install
npm run setup   # Interactive .env wizard (or: cp .env.example .env)
npm start       # Or double-click start.bat on Windows
```

### 1-Click Start & Stop (Windows)
- Double-click **`start.bat`** to spin up Everything AI + DeskDive on demand.
- Double-click **`stop.bat`** (e.g. before gaming) to shut down Node, DeskDive, and `cloudflared` cleanly — zero always-on background overhead.

### Platform Support
- **Windows (Full Support):** All features including PWA, Live Voice, DeskDive MCP cursor/screen control, YouTube Auto-Upload, Remote Desktop, FTS5 Memory, WhatsApp, and Email.
- **macOS (Partial Support):** Core server, PWA, BYOK AI, Live Voice, TTS, FTS5 Memory, WhatsApp, Email, and Cloudflare Tunnel work out of the box; OS cursor/screen automation (`remote_agent.py`, `capture.ps1`, `laptop_actions.js`) is Windows-first for now.

Open `http://localhost:3333` (or the printed `trycloudflare.com` URL on your phone).

---

## Security & Disclaimers

- **BYOK Only**: Always use your own API keys in `.env`.
- **WhatsApp Bridge**: Powered by `@whiskeysockets/baileys` (unofficial WhatsApp Web API). Do not use for spam or bulk messaging.
- **Desktop Automation**: DeskDive can move your cursor and type on your screen. Always verify target windows before unattended runs.

## License

MIT
