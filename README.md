<p align="center">
  <img src="./marimo-logo.png" alt="My Marimo logo" width="160" />
</p>

# My Marimo (MiniCPM-o 5.5 Edition) v0.5

> **Note:** This project is under active development and evolving rapidly. Building in public — expect lots of bugs right now while I build things out.

My Marimo is a useful, calm, local-first omni assistant built for **OpenBMB `MiniCPM-o 5.5`** — it can listen, see, and speak in real time, remember things for you in plain Markdown, help with everyday questions, take notes and reminders, and stay moldable for power users who want to plug in MCP. Runs from a single URL across desktop browsers, installed PWAs, and phones on your local network.

- **Zero Python required:** Native Node/TS Express 5 + `ws` bridge replaces external Python gateway/worker scripts.
- **Plain Markdown memory:** `data/SOUL.md`, `data/MEMORY.md`, `data/VOICE.md`, `data/REMINDERS.md`, `data/notes/YYYY-MM-DD.md`, and persistent `data/chats/*.json`.
- **Original adaptive pond UI:** Light Moss and Dark Moss themes centered around the living Marimo moss-ball presence across wide desktop, narrow corner windows, and mobile portrait.
- **Opt-in phone / LAN access:** Self-signed HTTPS listener with single-use 6-digit PIN pairing and revocable device tokens. Loopback (`127.0.0.1:3456`) remains the default.
- **Voice & language controls:** Reply language selector (`English` default, `Chinese`, or `Auto-match`), TTS toggle, output volume slider, and optional custom `.wav` reference voice upload in **Settings → Voice & Camera**.
- **Gated live tool calling + MCP:** Function calling (`fc_mode`) stays off by default for smooth real-time speech on consumer GPUs, and can be toggled on for high-VRAM setups or API backends (with `Allow` / `Always allow` / `Deny` confirmation cards).

## Requirements

- **Node.js** `^20.19.0` or `>=22.12.0` (Vite 8 range).
- **A `MiniCPM-o 5.5` backend** (direct `llama-omni-server` is the primary target):
  1. **Already-running `llama-omni-server`** (`http://127.0.0.1:19095`) — recommended external engine path.
  2. **Managed local runtime:** `llama-omni-server` (`npm run fetch:omni`) plus the 10-file `openbmb/MiniCPM-o-5_5-gguf` pack (**~23.3 GB disk**, **32 GB+ RAM** or **24 GB+ VRAM / unified memory** recommended; runs on 12 GB NVIDIA GPUs with `-ncmoe 35` MoE CPU offloading).
  3. **Compatibility option — Realtime WebSocket gateway / API:** An existing `ws://127.0.0.1:8066/v1/realtime` gateway or hosted API such as ModelBest.
- **OpenSSL** (only needed if you enable optional LAN HTTPS mode for phone access).

---

## Quick Start

### 1. Install and Run

```bash
npm install
npm run dev
```

- Web UI (dev): `http://127.0.0.1:5173`
- Backend API & WebSocket bridge (`/ws/omni`): `http://127.0.0.1:3456`

Production single-origin run (serves `web/dist/`, `/api/*`, and `/ws/omni` on one port):

```bash
npm run build
npm start
```

Open `http://127.0.0.1:3456`. You can install it as a standalone PWA window in Chrome, Edge, or Brave.

### 2. Connect MiniCPM-o 5.5

On first load, the 3-step setup wizard checks your hardware and lets you pick:

1. **External `llama-omni-server` (primary):** Point directly at `http://127.0.0.1:19095` — My Marimo's Node WebSocket bridge speaks `/backend` natively.
2. **Managed Local Runtime (primary):** Build/install `llama-omni-server` (`npm run fetch:omni`), download the 10-file `openbmb/MiniCPM-o-5_5-gguf` pack from HuggingFace or ModelScope under **Settings → Connection** (resumable atomic `.part` downloads), and click **Start**. By default, managed mode binds `127.0.0.1:19096` so it does not collide with an existing `:19095` server.
3. **Realtime Gateway / API (compatibility):** Point at `ws://127.0.0.1:8066/v1/realtime` (or a hosted `wss://.../v1/realtime` endpoint with optional API key stored server-side).

### Optional: Build `llama-omni-server`

```bash
npm run fetch:omni
```

Checks existing installs (`MARIMO_LLAMA_OMNI_BIN`, `data/bin/`, `~/llama.cpp-omni/build/bin/`, `PATH`) first; otherwise clones and builds `tc-mb/llama.cpp-omni` (`-DGGML_CUDA=ON` automatically when `nvcc` is present, Metal on macOS) into `data/bin/llama-omni-server`.

---

## Phone / LAN Access (HTTPS + Pairing)

Mobile browsers block microphone and camera access on plain HTTP. To use My Marimo from your phone on the same Wi-Fi network:

1. Open **Settings → Phone Access** on the host computer.
2. Enable **LAN HTTPS access** (default port `9530`, so it coexists cleanly with other local demos).
3. Click **Start pairing** to generate a single-use 6-digit PIN (valid 5 minutes).
4. Open `https://<host-lan-ip>:9530/` on your phone, accept the local self-signed certificate warning once, and enter the PIN.
5. Paired devices receive an `HttpOnly; Secure; SameSite=Lax` token cookie (SHA-256 hashed in `data/lan-devices.json`) and can be revoked anytime from Settings. Admin routes (runtime controls, LAN toggle, raw MCP config editing, raw API key updates) remain loopback-only; paired devices can still toggle and refresh existing MCP servers.

For away-from-home access via bring-your-own **Tailscale Serve** or **Cloudflare Tunnel + Access**, see [docs/remote-access.md](docs/remote-access.md). Both layer on top of the same single-user pairing token and host-only admin guards. My Marimo will not ship a hosted relay, add multi-user accounts, or expose unauthenticated loopback directly to the internet.

---

## Built-in Tools & Skills

All tools and skills are gated behind **`omniFcEnabled`** (off by default under **Settings → Voice & Camera** so live speech stays smooth on consumer GPUs). When enabled, Marimo exposes 11 built-in local tools (no confirmation prompt) alongside any connected MCP servers:

| Tool | What it does |
|---|---|
| `jot_note` | Appends a timestamped entry to `notes/YYYY-MM-DD.md`, saves a pinned fact to `MEMORY.md`, or saves a style preference to `VOICE.md`. |
| `read_notes` | Reads `today`, a specific `YYYY-MM-DD` daily note, `MEMORY.md`, `VOICE.md`, or `REMINDERS.md`. |
| `list_notes` | Lists core Markdown files and recent daily notes (`notes/YYYY-MM-DD.md`, newest first). |
| `search_notes` | Ranked keyword search across Markdown memory files and saved chat threads. |
| `add_reminder` | Appends a `- [ ]` task to `REMINDERS.md`, optionally with `@YYYY-MM-DD HH:MM` for timed alerts. |
| `complete_reminder` | Marks a uniquely matched reminder done (`- [x]`) or not done (`- [ ]`); asks instead of guessing on ambiguous matches. |
| `snooze_reminder` | Pushes a uniquely matched active reminder forward by a number of minutes (default 15); asks instead of guessing on ambiguous matches. |
| `remove_reminder` | Removes a matched reminder line from `REMINDERS.md`. |
| `remove_memory` | Removes a matched pinned fact from `MEMORY.md` or style cue from `VOICE.md`. |
| `take_photo` | Saves a snapshot from the active live camera or screen share to `data/photos/` (requesting a fresh high-res frame when available, falling back to the last streamed frame) and optionally logs it in today's daily note. Prompted for explicit photo requests only; Marimo already sees live video frames directly. |
| `load_skill` | Loads the full `SKILL.md` instructions for a skill in `data/skills/`. |

- **External MCP tools:** Stdio and Streamable HTTP servers configured in `data/mcp.json` (template in `data/mcp.example.json`) expose their enabled tools alongside the built-ins (listed first so external integrations are not overshadowed). Per-server `requireConfirm` and `toolConfirmOverrides` prompt with `Allow` / `Always allow` / `Deny` cards during live voice/video calls; typed `turn_based` chat skips tools that still require confirmation.
- **On-demand skills:** Skills are plain-Markdown playbooks (`data/skills/<name>/SKILL.md` with `name` and `description` frontmatter). Only each skill's name and description are added to the prompt; full instructions load when Marimo calls `load_skill` so the live voice prompt stays compact. Starter templates (`daily-review`, `meeting-notes`) live in `skills.example/` — copy any folder into `data/skills/` to activate it. Personal skills stay private in gitignored `data/skills/`. Skills stay read-only Markdown prompts (no script execution, auto-installers, UI builders, or skill marketplace).

---

## Configuration

| Variable or file | Default | Meaning |
|---|---|---|
| `HOST` | `127.0.0.1` | Address the loopback server binds to. |
| `PORT` | `3456` | Local HTTP/WebSocket port. |
| `MARIMO_DATA_DIR` | `data/` at repo root | Directory for memory, chats, models, certs, and config. |
| `MARIMO_LLAMA_OMNI_BIN` | auto-detected | Override path to `llama-omni-server`. |
| `MARIMO_REFLECTION_TIMEOUT_MS` | `30000` | Timeout for `turn_based` reflection extraction. |
| `MARIMO_ALLOWED_ORIGINS` | empty | Optional comma-separated extra `https://...` origins (e.g., Tailscale Serve or Cloudflare Access hostnames). Proxied loopback requests carrying `X-Forwarded-For` / `CF-Connecting-IP` / `Tailscale-User-Login` require a paired device token and enforce non-admin guards. |
| `VITE_API_URL` | `window.location.origin` | Optional API base override during Vite dev (Vite proxies `/api` and `/ws/omni` to `:3456` automatically). |
| `data/settings.json` | generated defaults | Runtime mode (`managed` / `external-engine` / `external-gateway`), URLs, API key (masked in responses), model dir, `omniFcEnabled`, `omniVisionEnabled`, `omniUseTts`, `omniOutputVolume`, `omniConnectSound`, `omniVoiceFile`, `omniLanguage` (`en` / `zh` / `auto`, default `en`), `omniMoeCpuLayers`, `omniContextSize`, `managedEnginePort`, theme (`light` / `dark-moss`), reflection & reminder settings, LAN HTTPS toggle/port. |
| `data/mcp.json` | `{"servers":[]}` | MCP servers, enabled tools, and confirmation overrides. |

## Data and state

Everything Marimo knows lives in `data/` (gitignored except `data/mcp.example.json`):

- `SOUL.md`: assistant persona and voice rules.
- `MEMORY.md`: pinned facts.
- `VOICE.md`: learned communication cues.
- `REMINDERS.md`: Markdown checklist (`@YYYY-MM-DD HH:MM` triggers banners, notifications, and chime when not in a live call).
- `reminder-state.json`: tracks already-notified reminders.
- `notes/YYYY-MM-DD.md`: daily notes and reflection wrap-ups.
- `photos/*.jpg|png`: camera/screen snapshots saved by `take_photo` during live video calls (listed via `/api/photos`, served via `/api/photos/:filename`, and browsable in **Memory → Photos**).
- `chats/*.json`: persistent conversation threads (tagged `voice`, `omni`, or `text`).
- `models/MiniCPM-o-5_5/`: 10-file GGUF model pack (root model + `vision/`, `audio/`, `tts/`, `token2wav-gguf/`).
- `bin/llama-omni-server`: optional locally built/installed omni engine binary.
- `certs/lan-cert.pem` & `certs/lan-key.pem`: self-signed LAN HTTPS certificate/key (mode `0600`).
- `lan-devices.json`: SHA-256 hashes of paired LAN device tokens.
- `llama-omni-server.pid`: orphan-cleanup PID tracking for managed engine runs.
- `omni-output/`: runtime output directory passed to `/v1/stream/omni_init`.
- `voices/*.wav`: optional user-uploaded reference voice clips for custom voice cloning (used in `external-engine` / `managed` modes; external Python gateways strip voice references).
- `skills/*/SKILL.md`: optional on-demand skills (`skills.example/` holds templates).

---

## Scope: My Marimo vs. Moss Agent

My Marimo is intentionally a **single-user, local-first personal utility omni assistant** built around **`MiniCPM-o 5.5`**, not a full agent harness. The heavy workspace and automation features live in the sibling desktop project **Moss Agent**.

**In scope for My Marimo:**
- Real-time full-duplex voice, live camera/screen vision, snapshots (`take_photo`), captions, and custom `.wav` voices via `MiniCPM-o 5.5` (with `llama-omni-server` as the primary path and `external-gateway` as compatibility).
- Plain Markdown daily planning and memory (`SOUL.md`, `MEMORY.md`, `VOICE.md`, `REMINDERS.md`, daily notes, persistent chats) plus lightweight `Reflect & Save` wrap-ups.
- Quiet single-turn typed text chat as a fallback when you are not in a live call.
- Opt-in `omniFcEnabled` tool calling (11 built-in tools + external MCP with confirmation cards) and read-only Markdown `SKILL.md` playbooks — kept lightweight with no new harness orchestration layers.
- Single-origin web app + PWA on loopback with opt-in LAN HTTPS pairing and BYO Tailscale Serve / Cloudflare Access remote access layered on single-user auth.

**Out of scope (non-goals):**
- **Belongs in Moss Agent:** Local codebase/project Spaces, file editing, diffs, undo checkpoints, and shell execution.
- **Belongs in Moss Agent:** Multi-agent systems, specialist Bots, Team Rooms, delegation, and sub-agents.
- **Belongs in Moss Agent:** Multi-step agent harness loops (Plan mode, mid-turn steering, autonomous retries, cron/background schedules, and chat-platform bridges such as Discord).
- **Belongs in Moss Agent:** Multi-model abstraction beyond `MiniCPM-o 5.5` (Ollama, LM Studio, or arbitrary OpenAI-compatible text endpoints).
- **Out of scope altogether:** Built-in fine-tuning / LoRA training pipelines, script-executing or marketplace-style skills, multi-user accounts, hosted cloud relays, or native Electron/Tauri installers.

---

## Updating & backing up

Everything personal lives in `data/` (gitignored except `data/mcp.example.json`). Back up `data/` before major changes or move it to a new machine to keep your notes, pinned memory, reminders, chats, photos, voices, skills, and settings.

To update an existing install:

```bash
git pull
npm install
npm run build
npm start
```

Restart the app after rebuilding. Your `data/` files are preserved across updates.

## Troubleshooting

- **Node version error on install or build:** Vite 8 requires Node `^20.19.0` or `>=22.12.0`. Check with `node -v` and switch to a supported Node release.
- **Port `3456` already in use (`EADDRINUSE`):** Another My Marimo server (or app) is already listening on `:3456`. Stop it or launch with `PORT=3457 npm start`. (When using `npm run dev`, the Vite proxy defaults to `:3456`.)
- **`npm run fetch:omni` says build tools are missing:** Install `git`, `cmake`, a C++ compiler, and `make`/`ninja` (`build-essential` on Ubuntu/Debian, Xcode Command Line Tools + `brew install cmake` on macOS, or Visual Studio C++ Build Tools on Windows), then re-run `npm run fetch:omni`.
- **Model download stops or refuses to start:** Make sure the target disk has ~24 GB+ free (downloads preflight free space with 1 GB headroom). Partial downloads resume automatically from `.part` files when you retry.
- **LAN HTTPS fails to enable or phone mic/camera is blocked:** Install `openssl` on the host so My Marimo can generate its local certificate, and always open the `https://<host-lan-ip>:9530/` URL on your phone rather than plain HTTP.
- **Tested setups:** Primary development and checks run on **Linux `x86_64` with Node 22**. macOS Apple Silicon (Metal) and Windows build/runtime paths are wired in `scripts/setup-llama-omni.mjs` and `server/src/runtime.ts`, but treat them as best-effort until tested on your machine.

---

## Checks

```bash
npm run typecheck
npm test
npm run build
```

GitHub Actions (`.github/workflows/ci.yml`) runs these checks plus `node --check scripts/setup-llama-omni.mjs` on pushes to `main` and pull requests. There is no lint script yet.

## Known limits

- Live voice/video calls stream **1-second (16,000-sample) audio units** paired with on-demand video frames and a **200 ms playback jitter buffer** (matching `llama.cpp-omni`'s TDM cadence), and use a compact voice prompt (~400 tokens) so channel startup stays fast.
- Custom `.wav` reference voices require **External Engine** (`:19095`) or **Managed Local** mode; external Python gateways (`:8066`) strip reference voice keys and always use the built-in voice. The reply language defaults to English (`omniLanguage: "en"`).
- `llama-omni-server` supports **one active full-duplex session** at a time. Opening a second tab or device shows a busy prompt with **Take over here** (or **Release lock** on the host).
- Function calling (`omniFcEnabled`) is **off by default** in live voice sessions because local consumer hardware (e.g., 12 GB VRAM / 32 GB Mac) can stutter under continuous audio + FC compute; use a hosted API or high-VRAM server if enabling it. Live `fc_duplex` sessions cap tool results at 3,000 chars, omit `take_photo` during audio-only calls, omit `load_skill` when no skills are installed, and auto-deny unconfirmed tool prompts after 60 seconds.
- Typed text messages and **Reflect & Save** run via `turn_based` WebSocket mode (TTS off). If a live call holds the single-session lock or the model is offline, **Reflect & Save** falls back to a compact deterministic transcript summary.
- Local `MiniCPM-o 5.5` requires ~23.3 GB disk and substantial RAM/VRAM; lightweight CPU-only machines should connect to a remote gateway or API instead.
- Web app includes a PWA manifest but no offline service worker.
- Loopback HTTP (`127.0.0.1:3456`) intentionally has no auth token and rejects non-loopback `Origin` headers; keep `HOST` on `127.0.0.1` and use the opt-in LAN HTTPS toggle for mobile devices.
