"""Word counting helpers."""

import re
from collections import Counter

_WORD = re.compile(r"[a-z0-9']+")


def words(text: str) -> list[str]:
    """The lower-case words of `text`, in order of appearance."""
    return _WORD.findall(text.lower())


def word_counts(text: str) -> dict[str, int]:
    """How many times each word occurs in `text`, ignoring case."""
    return dict(Counter(words(text)))
