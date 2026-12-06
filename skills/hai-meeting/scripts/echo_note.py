#!/usr/bin/env python3
"""hai-meeting — read and write Echo Meeting notes from outside Obsidian.

The note layout, section replacement, conversation folding and retitling are
ports of the plugin's own helpers in main.ts, so a note written here is
indistinguishable from one the plugin wrote. The prompts are imported from
py/echo_summarize.py: there is one copy of them, shared with the plugin.

    echo_note.py prompt   summary|conversation|title
    echo_note.py new      --dir DIR [--prefix meeting] [--source TEXT]
    echo_note.py transcript NOTE
    echo_note.py write    NOTE transcript|summary|conversation FILE|-
    echo_note.py title    NOTE "New title"
    echo_note.py status   NOTE

Standard library only; any python3 runs it.
"""
from __future__ import annotations

import argparse
import re
import sys
from datetime import datetime
from pathlib import Path

PLUGIN = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(PLUGIN / "py"))

SECTIONS = {
    "transcript": "Transcript",
    "summary": "Summary",
    "conversation": "Conversation",
}
PENDING = "_Pending._"


def _summarizer():
    try:
        import echo_summarize  # noqa: PLC0415
    except Exception as e:  # noqa: BLE001
        sys.exit(f"echo_note: cannot load {PLUGIN / 'py' / 'echo_summarize.py'}: {e}")
    return echo_summarize


# --- ports of main.ts helpers -------------------------------------------------

def note_markdown(ts: datetime, recording: str) -> str:
    created = ts.strftime("%Y-%m-%dT%H:%M")
    return "\n".join([
        "---",
        "type: meeting",
        f"created: {created}",
        f"updated: {created}",
        "tags: [meeting]",
        "source: echo-meeting",
        "---",
        "",
        f"# Meeting — {ts.strftime('%Y-%m-%d %H:%M')}",
        "",
        "## Recording",
        recording,
        "",
        "## Transcript",
        PENDING,
        "",
        "## Conversation",
        PENDING,
        "",
        "## Summary",
        PENDING,
        "",
    ])


def _bounds(lines: list[str], heading: str) -> tuple[int, int]:
    start = next((i for i, l in enumerate(lines) if l.strip() == f"## {heading}"), -1)
    if start == -1:
        return -1, -1
    end = len(lines)
    for i in range(start + 1, len(lines)):
        if re.match(r"^#{1,2} ", lines[i]):
            end = i
            break
    return start, end


def replace_section(content: str, heading: str, body: str) -> str:
    lines = content.split("\n")
    start, end = _bounds(lines, heading)
    if start == -1:
        return f"{content.rstrip()}\n\n## {heading}\n{body}\n"
    out = "\n".join([*lines[: start + 1], body, "", *lines[end:]])
    return re.sub(r"\n{3,}", "\n\n", out)


def section_body(content: str, heading: str) -> str:
    lines = content.split("\n")
    start, end = _bounds(lines, heading)
    return "" if start == -1 else "\n".join(lines[start + 1 : end]).strip()


def fold_conversation(body: str) -> str:
    """Collapse each topic's dialogue into a foldable callout (idempotent)."""
    if not body or "[!quote]- 💬" in body:
        return body
    lines = body.split("\n")
    out: list[str] = []
    i = 0
    while i < len(lines) and not lines[i].startswith("### "):
        out.append(lines[i])
        i += 1

    def flush(buf: list[str]) -> None:
        while buf and not buf[0].strip():
            buf.pop(0)
        while buf and not buf[-1].strip():
            buf.pop()
        if not buf:
            return
        out.append("> [!quote]- 💬 Full exchange")
        out.extend(">" if not l.strip() else f"> {l}" for l in buf)
        out.append("")

    while i < len(lines):
        if not lines[i].startswith("### "):
            i += 1
            continue
        out.append(lines[i])
        i += 1
        while i < len(lines) and not lines[i].strip():
            i += 1
        while i < len(lines) and lines[i].startswith(">"):
            out.append(lines[i])
            i += 1
        out.append("")
        buf: list[str] = []
        while i < len(lines) and not lines[i].startswith("### ") and lines[i].strip() != "---":
            buf.append(lines[i])
            i += 1
        flush(buf)
        if i < len(lines) and lines[i].strip() == "---":
            i += 1
    return re.sub(r"\n{3,}", "\n\n", "\n".join(out)).strip()


def retitle(note: Path, title: str) -> Path:
    clean = re.sub(r"[\"'“”‘’]", "", title)
    clean = re.sub(r"\.$", "", clean.strip()).strip()
    if not clean:
        sys.exit("echo_note: empty title")
    data = note.read_text(encoding="utf-8")
    data = re.sub(r"^#\s+.*$", lambda _: f"# {clean}", data, count=1, flags=re.M)
    if re.search(r"^title:", data, flags=re.M):
        data = re.sub(r"^title:.*$", lambda _: f"title: {clean}", data, count=1, flags=re.M)
    else:
        data = re.sub(r"^---\n", lambda _: f"---\ntitle: {clean}\n", data, count=1)
    note.write_text(data, encoding="utf-8")

    safe = re.sub(r'[\\/:*?"<>|#^\[\]]', "", clean).strip()[:60]
    prefix = re.sub(r"-meeting$", "", note.stem)
    # A note that was already retitled keeps its timestamp, not its old title.
    m = re.match(r"^(\d{4}-\d{2}-\d{2}-\d{4})\b", prefix)
    if m:
        prefix = m.group(1)
    target = note.with_name(f"{prefix} {safe}.md")
    if target == note:
        return note
    if target.exists():
        sys.exit(f"echo_note: title written, but not renamed — {target.name} already exists")
    note.rename(target)
    return target


# --- commands -----------------------------------------------------------------

def _note(path: str) -> Path:
    p = Path(path).expanduser()
    if not p.is_file():
        sys.exit(f"echo_note: note not found: {p}")
    return p


def _read_body(src: str) -> str:
    text = sys.stdin.read() if src == "-" else Path(src).expanduser().read_text(encoding="utf-8")
    text = text.strip()
    if not text:
        sys.exit("echo_note: nothing to write (empty input)")
    return text


def cmd_prompt(args: argparse.Namespace) -> None:
    es = _summarizer()
    sys.stdout.write({
        "summary": es.SYSTEM_PROMPT,
        "conversation": es.CONVERSATION_PROMPT,
        "title": es.TITLE_PROMPT,
    }[args.kind])


def cmd_new(args: argparse.Namespace) -> None:
    folder = Path(args.dir).expanduser()
    folder.mkdir(parents=True, exist_ok=True)
    ts = datetime.now()
    note = folder / f"{ts.strftime('%Y-%m-%d-%H%M')}-{args.prefix}.md"
    if note.exists():
        sys.exit(f"echo_note: already exists: {note}")
    note.write_text(note_markdown(ts, args.source), encoding="utf-8")
    print(note)


def cmd_transcript(args: argparse.Namespace) -> None:
    body = section_body(_note(args.note).read_text(encoding="utf-8"), "Transcript")
    if not body or body.startswith("_"):
        sys.exit("echo_note: the note has no transcript yet")
    sys.stdout.write(body)


def cmd_write(args: argparse.Namespace) -> None:
    note = _note(args.note)
    body = _read_body(args.file)
    if args.section in ("summary", "conversation"):
        try:
            _summarizer().validate(body, structured=True)
        except RuntimeError as e:
            sys.exit(f"echo_note: refused — {e}")
    if args.section == "conversation":
        body = fold_conversation(body)
    data = note.read_text(encoding="utf-8")
    note.write_text(replace_section(data, SECTIONS[args.section], body), encoding="utf-8")
    print(f"wrote ## {SECTIONS[args.section]} → {note}")


def cmd_title(args: argparse.Namespace) -> None:
    try:
        _summarizer().validate(args.title, structured=False)
    except RuntimeError as e:
        sys.exit(f"echo_note: refused — {e}")
    print(retitle(_note(args.note), args.title))


def cmd_status(args: argparse.Namespace) -> None:
    data = _note(args.note).read_text(encoding="utf-8")
    for key, heading in SECTIONS.items():
        body = section_body(data, heading)
        state = "missing" if not body else "pending" if body.startswith("_") else f"filled ({len(body.splitlines())} lines)"
        print(f"{key:<13}{state}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("prompt", help="print one of the plugin's prompts")
    p.add_argument("kind", choices=["summary", "conversation", "title"])
    p.set_defaults(fn=cmd_prompt)

    p = sub.add_parser("new", help="create an empty meeting note; prints its path")
    p.add_argument("--dir", required=True, help="folder to create the note in")
    p.add_argument("--prefix", default="meeting")
    p.add_argument("--source", default="_No recording._", help="line under ## Recording")
    p.set_defaults(fn=cmd_new)

    p = sub.add_parser("transcript", help="print the note's transcript")
    p.add_argument("note")
    p.set_defaults(fn=cmd_transcript)

    p = sub.add_parser("write", help="replace one section of the note")
    p.add_argument("note")
    p.add_argument("section", choices=list(SECTIONS))
    p.add_argument("file", help="file holding the section body, or - for stdin")
    p.set_defaults(fn=cmd_write)

    p = sub.add_parser("title", help="set the title and rename the note; prints the new path")
    p.add_argument("note")
    p.add_argument("title")
    p.set_defaults(fn=cmd_title)

    p = sub.add_parser("status", help="show which sections are filled")
    p.add_argument("note")
    p.set_defaults(fn=cmd_status)

    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
