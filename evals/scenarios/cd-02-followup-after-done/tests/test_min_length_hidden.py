import unittest

from wordstats.counts import top_words


class MinLengthHidden(unittest.TestCase):
    def test_short_words_are_ignored(self) -> None:
        self.assertEqual(top_words("a bb ccc bb ccc ccc", 3, min_length=2), [("ccc", 3), ("bb", 2)])

    def test_default_keeps_every_word(self) -> None:
        self.assertEqual(top_words("a a bb", 3), [("a", 2), ("bb", 1)])

    def test_min_length_is_a_keyword_argument(self) -> None:
        self.assertEqual(top_words("aa aa b", n=1, min_length=2), [("aa", 2)])

    def test_nothing_long_enough_is_empty(self) -> None:
        self.assertEqual(top_words("a b c", 3, min_length=2), [])

    def test_n_still_limits_the_result(self) -> None:
        self.assertEqual(top_words("aa aa bb bb cc", 2, min_length=2), [("aa", 2), ("bb", 2)])


if __name__ == "__main__":
    unittest.main()
