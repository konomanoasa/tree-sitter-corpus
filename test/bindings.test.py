import unittest
from importlib.resources import files
from types import CapsuleType

import tree_sitter_corpus as grammar

from tree_sitter import Language, Parser, Query, QueryCursor


class BindingsTest(unittest.TestCase):
    def test_exposes_corpus_language_and_heading_query(self):
        capsule = grammar.language()
        self.assertIsInstance(capsule, CapsuleType)
        language = Language(capsule)
        self.assertEqual(language.name, "corpus")
        source = b"===\nWords\n===\nx\n---\n(word)"
        root = Parser(language).parse(source).root_node
        self.assertEqual(root.type, "corpus")
        self.assertFalse(root.has_error)
        self.assertEqual(root.text, source)
        captures = QueryCursor(
            Query(language, grammar.HIGHLIGHTS_QUERY)
        ).captures(root)
        self.assertEqual(
            [node.text for node in captures["markup.heading"]], [b"Words"]
        )

    def test_package_contains_python_type_files(self):
        package = files(grammar)
        for filename in ("binding.pyi", "py.typed"):
            with self.subTest(filename=filename):
                self.assertTrue(package.joinpath(filename).is_file())


if __name__ == "__main__":
    unittest.main()
