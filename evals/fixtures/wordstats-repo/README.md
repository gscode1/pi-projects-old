# wordstats

A tiny word-frequency library written in Python (standard library only).

- `wordstats.counts.words(text)` splits text into lower-case words.
- `wordstats.counts.word_counts(text)` counts how often each word occurs, ignoring case.

The package lives in `wordstats/` and its tests in `tests/`. Run them from the repository root with

    python3 -m unittest discover -s tests
