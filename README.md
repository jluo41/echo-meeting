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
- Optional: **Rust** and **macOS 14.4+** to build EchoCapture (far-end audio).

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

### Getting the Azure Speech key

1. In the [Azure portal](https://portal.azure.com), create a **Speech** resource (Azure AI services → Speech).
2. Pick a **region** and a pricing tier: **Free (F0)** or **Standard (S0)**.
3. Open the resource → **Resource Management → Keys and Endpoint**. Copy **KEY 1** into `AZURE_SPEECH_KEY` and the **Location/Region** (e.g. `eastus`) into `AZURE_SPEECH_REGION`.

A key only works in the region it was created in. The whole-file pass uses Azure **Fast Transcription**, which is not offered in every region — check the fast-transcription column in Azure's [Speech regions table](https://learn.microsoft.com/azure/ai-services/speech-service/regions) before picking one.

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
5. **Each meeting makes three Claude calls.** Summary and conversation run on the **Summary model**, `opus` by default; the title always runs on `haiku`. Set the model to `sonnet` or `haiku` if you hit usage limits.
6. **Install ffmpeg where the plugin can find it.** Obsidian does not inherit your shell `PATH`. The plugin looks in `/opt/homebrew/bin` and `/usr/local/bin`; anywhere else, set **ffmpeg path**.
7. **Give absolute paths on each machine.** `data.json` is per-vault and stores **Python path**, **EchoCapture path** and **env.sh path** as absolute paths. Copying a vault or moving a folder leaves them pointing at nothing, and EchoCapture then fails silently.
8. **Grant permissions on first run.** macOS asks for microphone access for Obsidian, and audio-recording access for EchoCapture. If you dismissed a prompt, fix it in System Settings → Privacy & Security.
9. **Headphones decide what gets captured.** With **Auto by output** on, headphones switch on EchoCapture and the two-sided live transcript is kept as the final one; on speakers only the mic is used. The saved audio file is the mic side only when EchoCapture is the far-end source.
10. **Change the folder defaults.** **Note folder** and **Audio folder** default to the author's vault layout; the folders are created if missing.
11. **Live language detection is English + Chinese only**, and whole-file transcription uses the same two locales. Other languages need a code change in `main.ts`.

---

## What it costs

- **Azure Speech** is billed per audio hour, with separate rates for real-time and fast transcription; see the [pricing page](https://azure.microsoft.com/pricing/details/speech/). The Free (F0) tier includes 5 audio hours of real-time transcription per month.
- **A realtime meeting is transcribed more than once.** The mic is streamed live; with EchoCapture on, the far end is a second live stream; and the whole-file pass on stop is billed again when it runs. A one-hour headphone call is roughly two hours of real-time audio. **Batch** mode sends the audio once.
- **Claude** runs on your Claude Code login, so there is no per-call bill, but it counts against your plan's usage limits: three calls per meeting, each reading the full transcript — two on the **Summary model**, the title on `haiku`.

---

## Capturing far-end audio

A browser/Electron plugin can only open the **microphone**. Your meeting's other participants play through your **speakers/headphones** — so without extra setup, Echo only hears *you*. Pick one option:

### Option A — EchoCapture (recommended)

A native macOS helper that taps system audio directly (no routing tricks). Echo can auto-spawn it.

```bash
git clone https://github.com/jluo41/echo-capture.git ~/Desktop/EchoCapture
cd ~/Desktop/EchoCapture
cargo build --release   # needs Rust; the first build takes a few minutes
./pack.sh               # wraps the binary into a signed EchoCapture.app
```

Needs **macOS 14.4+**. Run `./pack.sh`: the plugin's default path points inside `EchoCapture.app`, and the app bundle carries the entitlement macOS needs to allow the audio tap. A bare `target/release/echo-capture` binary will not be found.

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

The panel:

```
🎙️ Echo Meeting
🔴 Recording  12:34
[ ⏹ Stop ]

This session
  Mode        realtime (live)
  Transcribe  azure-direct  ·  local
  Summary     opus  ·  OAuth Claude
  Note →      1-EVENT-SPACE/Meeting/
  Audio →     _WorkSpace/AssetStore/Recordings/

Live transcript
  [0:05] 🎙️ S1 Thanks for joining…
  [0:09] 🔊 S1 Happy to be here…

▶ open meeting note
```

In the **Transcribe** row, `local` means Azure Speech (direct) — the name is left over from an earlier design.

1. Open the **Echo Meeting** panel (ribbon mic icon).
2. Set your capture + transcription (above).
3. Press **record**. In **realtime** mode the note is created at once and the transcript fills in as you talk; in **batch** mode you get the transcript on stop.
4. **Stop** → Echo re-transcribes the full file (when needed) → writes **Summary** and **Conversation** → renames the note from its content → embeds the audio.

If the live stream dropped mid-meeting, Echo notices that the live transcript ends early and re-transcribes the whole recording.

### Commands

All three are in the command palette, so you can bind hotkeys to them.

| Command | What it does |
|---|---|
| **Open meeting panel** | Opens the side panel (same as the ribbon icon) |
| **Start/stop meeting recording** | Toggles recording without opening the panel |
| **Transcribe + summarize recording in current note** | Re-runs the pipeline on the audio embedded in the open note — use it after a failed run, or on a note whose recording you added by hand |

### What the note looks like

```markdown
---
type: meeting
created: 2026-01-15T10:00
tags: [meeting]
source: echo-meeting
---
# Meeting — 2026-01-15 10:00      ← replaced by a generated title

## Recording        the embedded audio file
## Transcript       timestamped lines: [m:ss] 🎙️ S1 … (you) / 🔊 S1 … (far end)
## Conversation     cleaned up and grouped by topic, each topic foldable
## Summary          the AI summary
```

Sections show `_Pending._` until they are filled. The audio file is saved to the **Audio folder** under the same base name.

**Pre-call checklist**
- [ ] Headphones on, **System audio via EchoCapture** on — *or* system output → multi-output (BlackHole)
- [ ] Echo input → your mic
- [ ] Zoom/Teams mic → your normal mic
- [ ] Env file has `AZURE_SPEECH_KEY` + `AZURE_SPEECH_REGION`

---

## How the transcript becomes notes

There is no separate skill or agent: the method is three prompts in [`py/echo_summarize.py`](py/echo_summarize.py). After transcription the plugin runs that script three times, piping the transcript in on stdin and writing each reply into the note.

| Run | Prompt in the script | Fills | Output |
|---|---|---|---|
| `echo_summarize.py` | `SYSTEM_PROMPT` | `## Summary` | TL;DR, an ASCII diagram, Key Points, Decisions, Action Items, Open Questions |
| `echo_summarize.py --conversation` | `CONVERSATION_PROMPT` | `## Conversation` | The transcript cleaned of filler and regrouped by topic, each with a one-line gist; speakers named when the transcript reveals who they are |
| `echo_summarize.py --title` | `TITLE_PROMPT` | the note title | A 4–8 word title |

All three write in the language of the transcript, treat the transcript as content (a question spoken in the meeting is not answered), and run with Claude's tools disabled, in a single turn.

**Claude is reached through your Claude Code login**, via `claude-agent-sdk`. Each run takes `--model opus | sonnet | haiku`: the **Summary model** setting for the summary and conversation, `haiku` for the title. A reply that is a usage-limit notice, or that lacks the expected headings, is rejected and reported as a failure instead of being written into the note.

**To change what the notes look like**, edit the prompts in `py/echo_summarize.py`; no rebuild is needed, the next recording uses them. To keep your version outside the plugin folder, copy the script and point **Summarizer script** at it.

**To run it by hand** on any transcript:

```bash
cd .obsidian/plugins/echo-meeting/py
pbpaste | .venv/bin/python echo_summarize.py --model sonnet
```

### From a Claude session: the `hai-meeting` skill

[`skills/hai-meeting`](skills/hai-meeting/SKILL.md) is a Claude Code skill that does the same writing step without Obsidian. Use it to:

- redo the summary of a note whose summary failed or that you want rewritten;
- turn a transcript from somewhere else (a file, pasted text) into a note;
- write a note for a discussion that was never recorded, including the Claude session you are in ("summarize our discussion").

It prints the prompts from `py/echo_summarize.py` and Claude writes the sections in that format, so there is one copy of the prompts and the notes match the plugin's. It needs only `python3`, not the venv. It cannot transcribe audio; that stays with the plugin.

Install it by linking, so it keeps reading the plugin's prompts:

```bash
ln -s /path/to/YourVault/.obsidian/plugins/echo-meeting/skills/hai-meeting ~/.claude/skills/hai-meeting
```

Then, in Claude Code: `/hai-meeting <note.md>`, or "summarize our discussion into a meeting note".

---

## Troubleshooting

Errors appear as Obsidian notices; details are in the developer console (`Cmd+Opt+I`), prefixed `[echo-meeting]`.

| What you see | Likely cause |
|---|---|
| `AZURE_SPEECH_KEY missing in env.sh` | Wrong **env.sh path**, or the line is not in `export KEY="value"` form |
| `Azure STT 401` | Key and `AZURE_SPEECH_REGION` do not match |
| `live unavailable (…) — recording; will transcribe on stop` | Live stream failed to start; the recording continues and is transcribed on stop |
| `transcription failed — ENOENT … .16k.mp3` | ffmpeg not found or could not read the recording — set **ffmpeg path** |
| `summary failed — empty response from claude_sdk` | Claude Code not installed or not logged in |
| `summary failed — python exited …` / `ENOENT` | Python venv missing, or **Python path** points nowhere |
| EchoCapture start notice, or no 🔊 lines | Wrong **EchoCapture path**, `./pack.sh` not run, or audio-recording permission denied |
| Sections stay `_Pending._` | A step failed; fix it, then run **Transcribe + summarize recording in current note** |
| Nothing changed after `git pull` | Run `npm run build` and reload the plugin |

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
skills/hai-meeting/    Claude Code skill: write the note from a Claude session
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
