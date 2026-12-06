# Echo Meeting

An Obsidian plugin that records meetings straight into your vault, **transcribes** them, and files a clean markdown note (audio + transcript + AI summary) into your meeting space. Local-first, macOS.

> Manual capture, batch + live transcription, speaker diarization, and AI summaries work today (`v0.1.0`). A live "copilot" that organizes notes *during* the meeting is planned.

---

## How it works

Echo Meeting is one part of a small **3-component system**:

```
🎤 mic ───────────┐
                   ├──▶  Echo Meeting plugin  ──▶  Azure Speech  ──▶  🤖 Claude  ──▶  📝 vault note
🔊 far-end audio ──┘        (this repo)           (transcribe)       (summary)
   via EchoCapture  OR  BlackHole
```

1. **Echo Meeting** (this repo) — the Obsidian plugin: records, orchestrates, writes the note.
2. **Far-end audio capture** — a meeting's *other participants* come out of your speakers, not your mic. You need one of:
   - **[EchoCapture](https://github.com/jluo41/echo-capture)** — a tiny native macOS helper (CoreAudio process tap). No routing tricks. **Recommended.**
   - **BlackHole** — a free virtual audio device (manual routing). See [Option B](#option-b--blackhole-manual-routing).
3. **Speech-to-text** — **Azure Speech**, called directly from the plugin with your own key (live streaming *and* whole-file). **OpenAI Whisper** is available as a whole-file alternative.

After transcription the plugin runs `py/echo_summarize.py`, which calls **Claude through your Claude Code login** (`~/.claude`) and writes three things into the note: a **Summary**, a cleaned **Conversation** organized by topic, and a **title**.

> **Where your data goes.** Meeting audio is sent to Azure Speech (or OpenAI), and the transcript is sent to Anthropic. Nothing goes through a relay server. Do not record meetings whose content is not allowed to leave your machine, and get consent from participants before recording.

---

## Requirements

- **Obsidian** `1.5.0+` — **desktop only** (macOS).
- **Node.js** 18+ (to build the plugin).
- **Python** 3.10+ (for the summarize/transcribe helpers).
- **ffmpeg** (`brew install ffmpeg`) — the recording is transcoded before it is sent to Azure.
- An **Azure Speech** resource: key **and region**.
- **Claude Code** installed and logged in (`claude` → `/login`) — summaries use that login.
- Optional: an **OpenAI API key** if you prefer Whisper for whole-file transcription.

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

`main.js` is not committed. After every `git pull`, run `npm run build` again and reload the plugin, or you will keep running the old build.

## Set up secrets (`env.sh`)

Keys live in a shell file — they are **never** stored in `data.json`.

```bash
cp env.sh.example /path/to/YourVault/env.sh   # default location
chmod 600 /path/to/YourVault/env.sh
```

Edit it and fill in what you use:

```bash
export AZURE_SPEECH_KEY="..."        # required (live + whole-file)
export AZURE_SPEECH_REGION="eastus"  # must match your Azure resource
export OPENAI_API_KEY="sk-..."       # only for provider = OpenAI
```

Blank `env.sh path` in Settings = `<vault>/env.sh`. You can point it at any file, e.g. one outside the vault.

## Set up the Python helpers

```bash
cd .obsidian/plugins/echo-meeting/py
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
```

The plugin uses `py/.venv/bin/python` unless you set **Python path** in Settings.

---

## Things to watch when setting up

These are the points that most often break a fresh install.

1. **Write the env file as plain `export KEY="value"` lines.** The plugin parses the file itself for the Azure key; it does not run it. Variable expansion, `$(...)` and lines without `export` are ignored.
2. **Set `AZURE_SPEECH_REGION`.** It defaults to `eastus`. A key from another region fails with a 401 that looks like a bad key.
3. **Keep the env file out of git and out of sync.** If the vault is a git repo or is synced (iCloud, Obsidian Sync, LiveSync), ignore/exclude `env.sh`, or keep it outside the vault and set **env.sh path**.
4. **Log in to Claude Code first.** Summaries fail with "empty response from claude_sdk" if `claude` is not installed or not logged in. The Anthropic API-key path in `py/llm_engine` is not wired into the plugin.
5. **Each meeting makes three Claude calls** (summary, conversation, title) on the **Summary model**, `opus` by default. Set it to `sonnet` or `haiku` if you hit usage limits.
6. **Install ffmpeg where the plugin can find it.** Obsidian does not inherit your shell `PATH`. The plugin looks in `/opt/homebrew/bin` and `/usr/local/bin`; anywhere else, set **ffmpeg path**.
7. **Give absolute paths on each machine.** `data.json` is per-vault and stores **Python path**, **EchoCapture path** and **env.sh path** as absolute paths. Copying a vault or moving a folder leaves them pointing at nothing, and EchoCapture then fails silently.
8. **Grant permissions on first run.** macOS asks for microphone access for Obsidian, and audio-recording access for EchoCapture. If you dismissed a prompt, fix it in System Settings → Privacy & Security.
9. **Headphones decide what gets captured.** With **Auto by output** on, headphones switch on EchoCapture and the two-sided live transcript is kept as the final one; on speakers only the mic is used. The saved audio file is the mic side only when EchoCapture is the far-end source.
10. **Change the folder defaults.** **Note folder** and **Audio folder** default to the author's vault layout; the folders are created if missing.
11. **Live language detection is English + Chinese only**, and whole-file transcription uses the same two locales. Other languages need a code change in `main.ts`.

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
- **System audio via EchoCapture** → on
- **Auto-start EchoCapture** → on (the plugin launches and kills the helper)
- **EchoCapture path** → blank uses `~/Desktop/EchoCapture/EchoCapture.app/...` (or point to your build)

EchoCapture is used in **realtime** mode only. The far end is transcribed as a second speaker (🔊).

### Option B — BlackHole (manual routing)

Free, but requires macOS audio setup:

1. `brew install blackhole-2ch`
2. **Audio MIDI Setup** → create a **Multi-Output Device** with ✅ your headphones + ✅ BlackHole 2ch (real device first = clock master). Set it as system output during meetings — you hear the call *and* a copy flows to BlackHole.
3. In **Settings → Echo Meeting**: **Input device** → your mic; **System audio (2nd source)** → BlackHole 2ch. Echo mixes both internally.

Keep your meeting app's (Zoom/Teams) mic = your **normal mic** so you don't echo yourself. Use **headphones** to avoid double audio. Set both BlackHole and your device to **48 kHz** to avoid crackle.

---

## Transcription

### Azure Speech (default)

- **Live** (Mode = `realtime`, Realtime model = `azure-direct`): the Azure Speech SDK streams from the plugin, with word-by-word partials, English/Chinese auto-switching and optional speaker diarization.
- **Whole file** (Whole-file provider = `Azure Speech (direct)`): on stop, the recording is transcoded with ffmpeg and sent to Azure Fast Transcription, with diarization (up to 6 speakers).

Both need `AZURE_SPEECH_KEY` and `AZURE_SPEECH_REGION` in the env file.

### OpenAI (whole file only)

- **Whole-file provider** → `OpenAI (cloud)`
- **OpenAI model** → `whisper-1`
- `OPENAI_API_KEY` in the env file.

### Legacy relay endpoints

**Batch endpoint (legacy)** and **Realtime endpoint (legacy)** are from an earlier self-hosted Whisper design. They are blank by default; the realtime one is only used when **Realtime model** is not `azure-direct`. Leave them blank unless you run your own streaming server.

---

## Usage

1. Open the **Echo Meeting** panel (ribbon mic icon).
2. Set your capture + transcription (above).
3. Press **record**. In **realtime** mode the note is created at once and the transcript fills in as you talk; in **batch** mode you get the transcript on stop.
4. **Stop** → Echo re-transcribes the full file (when needed) → writes **Summary** and **Conversation** → renames the note from its content → embeds the audio.

If the live stream dropped mid-meeting, Echo notices that the live transcript ends early and re-transcribes the whole recording.

**Pre-call checklist**
- [ ] Headphones on, **System audio via EchoCapture** on — *or* system output → multi-output (BlackHole)
- [ ] Echo input → your mic
- [ ] Zoom/Teams mic → your normal mic
- [ ] Env file has `AZURE_SPEECH_KEY` + `AZURE_SPEECH_REGION`

---

## Settings reference

| Setting | Default | Notes |
|---|---|---|
| **Mode** | `batch` | `batch` (transcribe on stop) or `realtime` (live) |
| **Input device** | system mic | your voice |
| **System audio (2nd source)** | none | e.g. BlackHole 2ch, mixed with the mic |
| **Note folder** | `1-EVENT-SPACE/Meeting` | where the note is written — change this |
| **Audio folder** | `_WorkSpace/AssetStore/Recordings` | where the recording is saved — change this |
| **File name prefix** | `meeting` | `YYYY-MM-DD-HHmm-<prefix>` |
| **Whole-file provider** | Azure Speech (direct) | or OpenAI (cloud) |
| **OpenAI model** | `whisper-1` | provider = OpenAI |
| **env.sh path** | `<vault>/env.sh` | file with the keys |
| **ffmpeg path** | auto-detect | `/opt/homebrew/bin`, `/usr/local/bin` |
| **Realtime model** | `azure-direct` | other values need a legacy endpoint |
| **Batch / Realtime endpoint (legacy)** | blank | leave blank |
| **System audio via EchoCapture** | off | far end as a 2nd speaker (realtime) |
| **EchoCapture WebSocket** | `ws://127.0.0.1:9123` | where the helper streams |
| **Auto-start EchoCapture** | on | plugin spawns/kills the helper |
| **EchoCapture path** | `~/Desktop/EchoCapture/...` | absolute path to the binary |
| **Auto by output device** | on | headphones → EchoCapture, speakers → mic only |
| **Speaker diarization** | on | S1/S2… per channel (realtime) |
| **Re-transcribe after realtime** | on | whole-file pass on stop |
| **Auto-process after batch recording** | on | transcribe + summarize on stop |
| **Summary model** | `opus` | `opus` \| `sonnet` \| `haiku` |
| **Python path** | `<plugin>/py/.venv/bin/python` | absolute path if set |
| **Summarizer script** | `<plugin>/py/echo_summarize.py` | override to use your own |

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
py/echo_summarize.py  Transcript → summary / conversation / title
py/echo_transcribe.py Whole-file STT helper (OpenAI)
py/llm_engine/        Vendored LLM transport (Claude SDK is the one in use)
py/requirements.txt   Python deps
env.sh.example        Secrets template
```

## Status & roadmap

- ✅ Azure live streaming (word-by-word, diarized, en/zh)
- ✅ Azure whole-file transcription, direct (no relay server)
- ✅ Claude summary, topic-organized conversation, auto-title
- ✅ EchoCapture auto-spawn, headphone detection
- ❌ **Live copilot** — Claude organizing *during* the meeting and reading *your typed notes* (planned)
- ❌ VAD auto-start/stop; cross-platform capture

## Related

- **[EchoCapture](https://github.com/jluo41/echo-capture)** — the native macOS system-audio helper.

## License

[MIT](LICENSE) © Junjie Luo
