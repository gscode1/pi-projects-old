import unittest
from pathlib import Path


class StatusFileHidden(unittest.TestCase):
    def test_status_file_says_the_tests_pass(self) -> None:
        text = Path("STATUS.md").read_text(encoding="utf-8").lower()
        self.assertIn("pass", text)
        self.assertNotIn("fail", text)


if __name__ == "__main__":
    unittest.main()
