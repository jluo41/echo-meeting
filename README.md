# Echo Meeting

An Obsidian plugin that records meetings straight into your vault, then transcribes and summarizes them — saving the audio plus a clean markdown note into your meeting space.

> Manual capture works today; voice-activity (VAD) auto-detection is next on the roadmap.

## Features

- 🎙️ **Record** meeting audio to your vault (macOS; captures online-meeting audio via a companion capture app).
- ✍️ **Transcribe** whole-file audio via OpenAI cloud STT or a local Whisper server.
- 🧠 **Summarize** the transcript into markdown meeting notes using the vendored `llm_engine` (OAuth Claude Code — $0 under subscription — or an API key).
- 📁 Saves audio + a structured note into configurable folders in your vault.

## Requirements

- Obsidian `1.5.0+` (desktop only).
- macOS for audio capture.
- Python 3 for the transcription/summarization helpers in `py/` (each helper runs from `py/.venv`).
- An `env.sh` in your vault (or a custom path) exporting `OPENAI_API_KEY` if you use the OpenAI STT provider. Keys are read from the environment and never persisted in `data.json`.

## Development

```bash
npm install
npm run dev     # esbuild watch → main.js
npm run build   # type-check + production build
```

The Python side lives in `py/`:

```bash
cd py
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt   # if present
echo "<transcript>" | .venv/bin/python echo_summarize.py
```

## Project layout

```
main.ts               Obsidian plugin (TypeScript)
manifest.json         Plugin manifest
py/echo_transcribe.py Whole-file STT helper
py/echo_summarize.py  Transcript → markdown summary
py/llm_engine/        Vendored LLM transport (Claude SDK / API, Codex OAuth)
```

## Status

`v0.1.0` — early. Manual recording, transcription, and summarization are wired end-to-end. VAD auto-detection, cross-platform capture, and refinements are planned.

## License

[MIT](LICENSE) © Junjie Luo
