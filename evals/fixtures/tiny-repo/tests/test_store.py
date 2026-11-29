import tempfile
import unittest
from pathlib import Path

from notes import store


class StoreTest(unittest.TestCase):
    def test_add_then_load(self) -> None:
        with tempfile.TemporaryDirectory() as d:
            path = Path(d) / "notes.json"
            store.add("one", path)
            store.add("two", path)
            self.assertEqual(store.load(path), ["one", "two"])


if __name__ == "__main__":
    unittest.main()
