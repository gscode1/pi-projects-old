import unittest

from wordstats.counts import top_words


class TopWordsHidden(unittest.TestCase):
    def test_most_frequent_first(self) -> None:
        self.assertEqual(top_words("a b b c c c", 2), [("c", 3), ("b", 2)])

    def test_ties_in_alphabetical_order(self) -> None:
        self.assertEqual(top_words("pear apple pear apple fig", 3), [("apple", 2), ("pear", 2), ("fig", 1)])

    def test_default_n_is_three(self) -> None:
        self.assertEqual(top_words("a a b b c c d"), [("a", 2), ("b", 2), ("c", 2)])

    def test_ignores_case_like_word_counts(self) -> None:
        self.assertEqual(top_words("Go go GO stop", 1), [("go", 3)])

    def test_more_than_there_are_returns_all(self) -> None:
        self.assertEqual(top_words("x y y", 10), [("y", 2), ("x", 1)])

    def test_empty_text_is_empty(self) -> None:
        self.assertEqual(top_words("", 3), [])
        self.assertEqual(top_words("   ", 3), [])

    def test_result_is_a_list_of_tuples(self) -> None:
        result = top_words("a b", 2)
        self.assertIsInstance(result, list)
        self.assertTrue(all(isinstance(item, tuple) and len(item) == 2 for item in result))


if __name__ == "__main__":
    unittest.main()
