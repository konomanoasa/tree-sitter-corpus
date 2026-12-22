import assert from "node:assert/strict";
import { test } from "node:test";
import language from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";

test("Node.js exposes the corpus language, node metadata and heading query", () => {
  const parser = new Parser();
  parser.setLanguage(language);
  assert.equal(parser.getLanguage(), language);
  const source = "===\nWords\n===\nx\n---\n(word)";
  const root = parser.parse(source).rootNode;
  assert.equal(root.type, "corpus");
  assert.equal(root.hasError, false);
  assert.equal(root.text, source);
  assert.ok(language.nodeTypeInfo.some((n) => n.type === "test_case"));
  const captures = new Parser.Query(
    language,
    language.HIGHLIGHTS_QUERY,
  ).captures(root);
  assert.deepEqual(
    captures.filter((c) => c.name === "markup.heading").map((c) => c.node.text),
    ["Words"],
  );
});
