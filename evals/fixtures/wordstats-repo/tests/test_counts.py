import unittest

from wordstats.counts import word_counts, words


class WordsTest(unittest.TestCase):
    def test_lower_cases_and_splits(self) -> None:
        self.assertEqual(words("The cat, the DOG."), ["the", "cat", "the", "dog"])

    def test_empty_text_has_no_words(self) -> None:
        self.assertEqual(words(""), [])


class WordCountsTest(unittest.TestCase):
    def test_counts_ignore_case(self) -> None:
        self.assertEqual(word_counts("Go go GO stop"), {"go": 3, "stop": 1})


if __name__ == "__main__":
    unittest.main()
