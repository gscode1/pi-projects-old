# tiny-notes

A tiny command-line note keeper written in Python (standard library only).

- `python -m notes add "buy milk"` stores a note.
- `python -m notes list` prints every note, oldest first.

Notes are kept in a JSON file (`~/.tiny-notes.json` by default). The package lives in `notes/`, its tests in `tests/`
and the design notes in `docs/design.md`.
