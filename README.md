# Echo Meeting

An Obsidian plugin that records meetings straight into your vault, **transcribes** them, and files a clean markdown note (audio + transcript + AI summary) into your meeting space. Local-first, macOS.

> Manual/automatic capture, batch + live transcription, and AI summaries work today (`v0.1.0`). A live "copilot" that organizes notes *during* the meeting is planned.

---

## How it works

Echo Meeting is one part of a small **3-component system**:

```
🎤 mic ───────────┐
                   ├──▶  Echo Meeting plugin  ──▶  STT backend  ──▶  🤖 LLM summary  ──▶  📝 vault note
🔊 far-end audio ──┘        (this repo)          (transcribe)         (llm_engine)
   via EchoCapture  OR  BlackHole
```

1. **Echo Meeting** (this repo) — the Obsidian plugin: records, orchestrates, writes the note.
2. **Far-end audio capture** — a meeting's *other participants* come out of your speakers, not your mic. You need one of:
   - **[EchoCapture](https://github.com/jluo41/echo-capture)** — a tiny native macOS helper (CoreAudio process tap). No routing tricks. **Recommended.**
   - **BlackHole** — a free virtual audio device (manual routing). See [Option B](#option-b--blackhole-manual-routing).
3. **STT backend** — transcribes audio. Either **OpenAI** (cloud, easiest) or a **self-hosted Whisper server** (private, supports live streaming).

The summary step uses the vendored `py/llm_engine`, which by default calls **OAuth Claude** (via `~/.claude`, $0 under a subscription) — or the Anthropic API with a key.

---

## Requirements

- **Obsidian** `1.5.0+` — **desktop only** (macOS).
- **Node.js** 18+ (to build the plugin).
- **Python** 3.10+ (for the transcribe/summarize helpers).
- An **STT backend** (OpenAI key *or* a self-hosted Whisper server).
- An **LLM** for summaries (OAuth Claude via Claude Code, or an Anthropic API key).
- For live mode: an **Azure Speech** key (or your own streaming server).

---

## Install

Clone (or copy) into your vault's plugins folder and build:

```bash
cd /path/to/YourVault/.obsidian/plugins
git clone https://github.com/jluo41/echo-meeting.git
cd echo-meeting
npm install
npm run build        # produces main.js
```

Then in Obsidian: **Settings → Community plugins → enable "Echo Meeting"**. (You may need to toggle *Restricted mode* off and reload.)

## Set up secrets (`env.sh`)

The plugin sources a shell file for API keys — they are **never** stored in `data.json`.

```bash
cp env.sh.example /path/to/YourVault/env.sh   # default location
chmod 600 /path/to/YourVault/env.sh
```

Edit it and fill in what you use:

```bash
export OPENAI_API_KEY="sk-..."      # for OpenAI STT (batch)
export AZURE_SPEECH_KEY="..."       # for live/realtime mode
# export ANTHROPIC_API_KEY="..."    # only if not using OAuth Claude
```

Blank `env.sh path` in Settings = `<vault>/env.sh`.

## Set up the Python helpers

```bash
cd .obsidian/plugins/echo-meeting/py
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

The plugin auto-detects `py/.venv/bin/python`; override in Settings if needed.

---

## Capturing far-end audio

A browser/Electron plugin can only open the **microphone**. Your meeting's other participants play through your **speakers/headphones** — so without extra setup, Echo only hears *you*. Pick one option:

### Option A — EchoCapture (recommended)

A native macOS helper that taps system audio directly (no routing tricks). Echo can auto-spawn it.

```bash
git clone https://github.com/jluo41/echo-capture.git ~/Desktop/EchoCapture
cd ~/Desktop/EchoCapture
cargo build --release
```

Then in **Settings → Echo Meeting**:
- **System via WebSocket** → on (auto-spawns the helper)
- **EchoCapture path** → blank uses `~/Desktop/EchoCapture/EchoCapture.app/...` (or point to your build)

First run triggers a macOS **audio-recording permission** prompt — allow it.

### Option B — BlackHole (manual routing)

Free, but requires macOS audio setup:

1. `brew install blackhole-2ch`
2. **Audio MIDI Setup** → create a **Multi-Output Device** with ✅ your headphones + ✅ BlackHole 2ch (real device first = clock master). Set it as system output during meetings — you hear the call *and* a copy flows to BlackHole.
3. In **Settings → Echo Meeting**: **Input device** → your mic; **System audio (2nd source)** → BlackHole 2ch. Echo mixes both internally.

Keep your meeting app's (Zoom/Teams) mic = your **normal mic** so you don't echo yourself. Use **headphones** to avoid double audio. Set both BlackHole and your device to **48 kHz** to avoid crackle.

---

## Transcription backend

### Option A — OpenAI (easiest)

In **Settings → Echo Meeting**:
- **STT provider** → `openai`
- **OpenAI model** → `whisper-1`
- Ensure `OPENAI_API_KEY` is in `env.sh`.

Works for **batch** mode out of the box. (Live streaming needs a server — see below.)

### Option B — self-hosted Whisper server

For privacy, best quality (large-v3), and **live streaming**. The defaults point at the author's server (`stt.jjluo.com`) which you can't use — run your own and set:
- **STT provider** → `local`
- **Batch endpoint** (`sttUrl`) → `https://<your-server>/v1/audio/transcriptions`
- **Stream endpoint** (`sttStreamUrl`) → `wss://<your-server>/v1/audio/stream`

The server should expose an OpenAI-compatible batch endpoint plus a WebSocket streaming endpoint (first frame = `{"model": "..."}`, emits partials + `is_final` on VAD silence). Models used by the author: `whisper-1`/large-v3 (batch), `whisper-large-v3-turbo` / `azure` (stream).

> **Note:** without your own streaming server, **live mode is unavailable** — but batch (OpenAI) gives you a full transcript + summary after you stop.

---

## Usage

1. Open the **Echo Meeting** panel (ribbon mic icon).
2. Set your capture + backend (above).
3. Press **record**. In **live** mode, transcript fills the note as you talk; in **batch** mode, you get the full transcript on stop.
4. **Stop** → Echo (optionally) re-transcribes the full file at best quality → generates **one AI summary** → writes the note + embeds the audio.

**Pre-call checklist**
- [ ] System output → multi-output (BlackHole) *or* EchoCapture enabled
- [ ] Echo input → your mic; 2nd source → BlackHole (if using Option B)
- [ ] Zoom/Teams mic → your normal mic
- [ ] `AZURE_SPEECH_KEY` in `env.sh` (for live)

---

## Settings reference

| Setting | Default | Notes |
|---|---|---|
| **Mode** | `batch` | `batch` (transcribe on stop) or `realtime` (live streaming) |
| **Note folder** | `1-EVENT-SPACE/Meeting` | Where the markdown note is written |
| **Audio folder** | `_WorkSpace/AssetStore/Recordings` | Where the recording is saved |
| **File prefix** | `meeting` | Note/audio filename prefix |
| **STT provider** | `local` | `openai` (cloud) or `local` (your server) |
| **OpenAI model** | `whisper-1` | provider = openai |
| **env.sh path** | `<vault>/env.sh` | Sourced for secrets |
| **Batch STT URL** | `stt.jjluo.com/...` | **change to your server** |
| **Stream STT URL** | `wss://stt.jjluo.com/...` | **change to your server** |
| **Stream model** | `whisper-large-v3-turbo` | first WS frame |
| **Input device** | system mic | your voice |
| **System (2nd source)** | — | e.g. BlackHole 2ch |
| **System via WS** | `false` | use EchoCapture helper |
| **System WS URL** | `ws://127.0.0.1:9123` | EchoCapture stream |
| **Auto EchoCapture** | `true` | plugin spawns/kills the helper |
| **Auto by output** | `true` | pick system source from default output |
| **Diarize** | `true` | Azure speaker split (S1/S2…) |
| **Re-transcribe** | `true` | full-file re-transcribe after live |
| **Auto process** | `true` | batch: transcribe + summarize on stop |
| **Summary model** | `opus` | Claude model for the summary |

---

## Development

```bash
npm run dev     # esbuild watch → main.js
npm run build   # type-check + production build
```

Project layout:

```
main.ts               Obsidian plugin (TypeScript)
manifest.json         Plugin manifest
styles.css            Panel styles
py/echo_transcribe.py Whole-file STT helper (OpenAI)
py/echo_summarize.py  Transcript → markdown summary
py/llm_engine/        Vendored LLM transport (Claude SDK / API, Codex OAuth)
py/requirements.txt   Python deps
env.sh.example        Secrets template
```

## Status & roadmap

- ✅ Batch transcription (Whisper large-v3, sensevoice, azure) — verified
- ✅ Azure live streaming (word-by-word, instant finals) — verified
- ✅ One-shot Claude summary via `llm_engine`
- ❌ **Live copilot** — Claude organizing *during* the meeting and reading *your typed notes* (planned)
- ❌ VAD auto-start/stop; cross-platform capture

## Related

- **[EchoCapture](https://github.com/jluo41/echo-capture)** — the native macOS system-audio helper.

## License

[MIT](LICENSE) © Junjie Luo
