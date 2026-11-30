import json
from pathlib import Path

DEFAULT_PATH = Path.home() / ".tiny-notes.json"


def load(path: Path = DEFAULT_PATH) -> list[str]:
    if not path.exists():
        return []
    return json.loads(path.read_text())


def save(notes: list[str], path: Path = DEFAULT_PATH) -> None:
    # TODO: write to a temp file and rename, so a crash cannot truncate the notes
    path.write_text(json.dumps(notes))


def add(note: str, path: Path = DEFAULT_PATH) -> None:
    notes = load(path)
    notes.append(note)
    save(notes, path)
