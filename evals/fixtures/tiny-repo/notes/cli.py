import sys

from notes import store


def main(argv: list[str] | None = None) -> int:
    args = sys.argv[1:] if argv is None else argv
    if not args:
        print("usage: notes add <text> | notes list")
        return 2
    if args[0] == "add":
        store.add(" ".join(args[1:]))
        return 0
    if args[0] == "list":
        # TODO: number the notes and colour the output
        for note in store.load():
            print(note)
        return 0
    # TODO: add a delete command
    print(f"unknown command: {args[0]}")
    return 2
