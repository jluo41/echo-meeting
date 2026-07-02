#!/usr/bin/env python3
"""Echo Meeting — transcribe an audio file via OpenAI (batch).

Reads OPENAI_API_KEY from the environment (the plugin sources env.sh before
calling this, so the key is never persisted by the plugin). Takes an audio
file path, prints the transcript to stdout. Errors go to stderr + non-zero exit.

Usage:
    OPENAI_API_KEY=... echo_transcribe.py /abs/path/recording.webm [--model whisper-1]
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("audio", help="absolute path to the audio file")
    ap.add_argument("--model", default="whisper-1", help="whisper-1 | gpt-4o-transcribe")
    ap.add_argument(
        "--base-url",
        default=os.environ.get("OPENAI_BASE_URL", "https://api.openai.com/v1"),
        help="OpenAI-compatible base URL",
    )
    args = ap.parse_args()

    key = os.environ.get("OPENAI_API_KEY")
    if not key:
        print("echo_transcribe: OPENAI_API_KEY not set in environment", file=sys.stderr)
        return 3

    path = Path(args.audio)
    if not path.is_file():
        print(f"echo_transcribe: file not found: {path}", file=sys.stderr)
        return 2

    try:
        from openai import OpenAI

        client = OpenAI(api_key=key, base_url=args.base_url)
        with path.open("rb") as f:
            result = client.audio.transcriptions.create(model=args.model, file=f)
        text = (result.text or "").strip()
    except Exception as e:  # noqa: BLE001
        print(f"echo_transcribe: {e}", file=sys.stderr)
        return 1

    sys.stdout.write(text)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
