import assert from "node:assert/strict";
import Parser from "tree-sitter";
import language from "../../bindings/node/index.js";
import { grammars } from "../../scripts/tree-sitter.js";

export function createParser() {
  const parser = new Parser();
  parser.setLanguage(language);
  return parser;
}

export const cliFiles = [
  "src",
  "tree-sitter.json",
  ...grammars[0].externalFiles,
  grammars[0].highlights,
];

export function cases(source) {
  const parser = createParser();
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false, root.toString());
  return root.namedChildren.filter((node) => node.type === "test_case");
}
