import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Corpus from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";
import { createTreeSitter, root } from "../scripts/tree-sitter.js";
import { createParser } from "./support/parser.js";

test("the query captures the selected divider and leaves the three input lines uncolored", () => {
  const source =
    "===\nWords\n:language(probe)\n===\na\n---\n; input\n------\n;\n; note\n(root name: (word))";
  const parser = createParser();
  const node = parser.parse(source).rootNode;
  const query = new Parser.Query(Corpus, Corpus.HIGHLIGHTS_QUERY);
  const captures = query.captures(node);
  const body = node.firstNamedChild?.childForFieldName("input");
  assert.ok(body);
  assert.equal(body.text, "a\n---\n; input");
  assert.deepEqual(
    captures
      .filter(({ name }) => name === "comment")
      .map(({ node }) => node.text),
    [";", ";", " note"],
  );
  assert.deepEqual(
    captures.filter(
      ({ node }) =>
        node.startIndex < body.endIndex && node.endIndex > body.startIndex,
    ),
    [],
  );
  assert.deepEqual(
    captures
      .filter(({ node }) => node.type === "divider")
      .map(({ name, node }) => [name, node.text]),
    [["punctuation.delimiter", "------"]],
  );
  assert.deepEqual(
    captures.filter(({ name }) => name === "type").map(({ node }) => node.text),
    ["root", "word"],
  );
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "words.txt");
    const allowed = join(runner.directory, "captures.txt");
    writeFileSync(path, source);
    const config = JSON.parse(
      readFileSync(join(root, ".tsqueryrc.json"), "utf8"),
    );
    writeFileSync(
      allowed,
      Object.keys(config.valid_captures.highlights).join("\n"),
    );
    const result = runner.run([
      "highlight",
      "--check",
      "--captures-path",
      allowed,
      "--config-path",
      runner.configPath,
      "--scope",
      "source.corpus",
      path,
    ]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes("Words"), result.stderr);
  } finally {
    runner.close();
  }
});

test("quoted text highlights escapes according to the output format and recovery marker", () => {
  const parser = createParser();
  const source =
    '===\nT\n:cst\n===\nabc\n---\n0:0 - 0:3 "a\\nb"\n0:0 - 0:3 word `a\\`b`\n0:3 - 0:3 MISSING: "\\n"\n0:3 - 0:4 "c\\"d\n' +
    "===\nS\n===\nx\n---\n(r (MISSING \"\\n\") (UNEXPECTED '\\n'))";
  const query = new Parser.Query(Corpus, Corpus.HIGHLIGHTS_QUERY);
  const captures = query.captures(parser.parse(source).rootNode);
  assert.deepEqual(
    captures
      .filter(
        ({ node }) =>
          node.parent?.type === "quoted_symbol" ||
          node.parent?.type === "source_text",
      )
      .map(({ name, node }) => [node.text, name]),
    [
      ['"', "punctuation.delimiter"],
      ["a", "string"],
      ["\\n", "string.escape"],
      ["b", "string"],
      ['"', "punctuation.delimiter"],
      ["`", "punctuation.delimiter"],
      ["a", "string"],
      ["\\`", "string.escape"],
      ["b", "string"],
      ["`", "punctuation.delimiter"],
      ['"', "punctuation.delimiter"],
      ["\\n", "string"],
      ['"', "punctuation.delimiter"],
      ['"', "punctuation.delimiter"],
      ["c", "string"],
      ['\\"', "string.escape"],
      ["d", "string"],
      ['"', "punctuation.delimiter"],
      ["\\n", "string"],
      ['"', "punctuation.delimiter"],
      ["'", "punctuation.delimiter"],
      ["\\n", "string.escape"],
      ["'", "punctuation.delimiter"],
    ],
  );
});

test("a damaged test name, node type, and coordinate highlight only their decodable fragments", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "fragments.txt");
    const bad = Buffer.from([255]);
    writeFileSync(
      path,
      Buffer.concat([
        Buffer.from("===\nTi"),
        bad,
        Buffer.from("tle\n===\nx\n---\n(no"),
        bad,
        Buffer.from("de)\n===\nCST\n:cst\n===\ny\n---\n1"),
        bad,
        Buffer.from("2:0 - 1:3 word"),
      ]),
    );
    const result = runner.run([
      "query",
      "--scope",
      "source.corpus",
      "--captures",
      join(root, "queries/highlights.scm"),
      path,
    ]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const ranges = result.stdout
      .split("\n")
      .filter(
        (line) =>
          line.includes(" - markup.heading,") ||
          line.includes(" - type,") ||
          line.includes(" - number,"),
      )
      .map((line) =>
        line.slice(line.indexOf(" - ") + 3, line.indexOf(", text:")),
      );
    assert.deepEqual(ranges, [
      "markup.heading, start: (1, 0), end: (1, 2)",
      "markup.heading, start: (1, 3), end: (1, 6)",
      "type, start: (5, 1), end: (5, 3)",
      "type, start: (5, 4), end: (5, 6)",
      "markup.heading, start: (7, 0), end: (7, 3)",
      "number, start: (12, 0), end: (12, 1)",
      "number, start: (12, 2), end: (12, 3)",
      "number, start: (12, 4), end: (12, 5)",
      "number, start: (12, 8), end: (12, 9)",
      "number, start: (12, 10), end: (12, 11)",
      "type, start: (12, 12), end: (12, 16)",
    ]);
  } finally {
    runner.close();
  }
});
