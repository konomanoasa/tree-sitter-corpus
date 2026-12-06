import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Corpus from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";
import { copyFiles, createTreeSitter } from "../scripts/tree-sitter.js";

test("blank header lines retain both cases and diverge from CLI discovery only at the specified boundaries", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const runner = createTreeSitter();
  try {
    copyFiles(["src", "tree-sitter.json", "queries"], runner.directory);
    const directory = join(runner.directory, "test", "corpus");
    mkdirSync(directory, { recursive: true });
    for (const eol of ["\n", "\r\n"]) {
      for (const { lines, title, cliNames } of [
        { lines: ["A", "B"], title: `A${eol}B`, cliNames: [`A${eol}B`] },
        { lines: ["", "A"], title: "A", cliNames: [] },
        { lines: ["A", " \t", "B"], title: `A${eol} \t${eol}B`, cliNames: [] },
        { lines: ["A", ""], title: "A", cliNames: [] },
        { lines: ["A", "　", ":language(corpus)"], title: "A", cliNames: [] },
        { lines: ["A", ":language(corpus)", ""], title: "A", cliNames: ["A"] },
        { lines: ["　"], title: undefined, cliNames: [] },
        { lines: [], title: undefined, cliNames: [""] },
      ]) {
        const output = "(corpus (preamble))";
        const first = ["===", ...lines, "===", "one", "---", output, ""].join(
          eol,
        );
        const second = ["===", "Next", "===", "two", "---", output].join(eol);
        const root = parser.parse(first + second).rootNode;
        assert.equal(root.hasError, false);
        assert.deepEqual(
          root.namedChildren.map((n) => n.type),
          ["test_case", "test_case"],
        );
        const [entry, next] = root.namedChildren;
        for (const { node, name, input } of [
          { node: entry, name: title, input: "one" },
          { node: next, name: "Next", input: "two" },
        ]) {
          const header = node.childForFieldName("header");
          assert.ok(header);
          assert.equal(header.childForFieldName("name")?.text, name);
          assert.equal(node.childForFieldName("input")?.text, input);
          assert.equal(node.childForFieldName("divider")?.text, "---");
          assert.equal(node.childForFieldName("expected")?.text, output);
          assert.deepEqual(
            node
              .descendantsOfType("syntax_issue")
              .map((issue) => [
                issue.parent?.type,
                issue.firstNamedChild?.firstNamedChild?.type,
              ]),
            name === undefined ? [["header", "missing_test_name"]] : [],
          );
        }
        // Isolate CLI discovery so a rejected header cannot consume the next fixture.
        writeFileSync(join(directory, "header.txt"), first);
        const result = runner.run(["test", "--json-summary"], {
          cwd: runner.directory,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        const summary = JSON.parse(result.stdout);
        assert.deepEqual(
          summary.parse_results.flatMap((file) =>
            file.children.map((child) => child.name),
          ),
          cliNames,
          first,
        );
      }
    }
  } finally {
    runner.close();
  }
});

test("each decoding failure has one issue at its original byte range throughout both output formats", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "encoding.txt");
    const data = Buffer.from(
      [
        "P!",
        "===!",
        "Ti!tle",
        ":language(a!b)",
        "head!text",
        "===!",
        "x!!y",
        "---!",
        "; c!t",
        '(n!m "x!x" k!y: (child) !)',
        "===!",
        "Second",
        ":cst",
        "===!",
        "y",
        "---!",
        "0:0 - 0:1   f!d: w!d `s!s`",
        "1!2:3!4 - 5!6:7!8   name: word",
      ].join("\n"),
      "ascii",
    );
    for (let index = 0; index < data.length; index++)
      if (data[index] === 33) data[index] = 255;
    writeFileSync(path, data);
    const result = runner.run(["parse", "--scope", "source.corpus", path]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const lines = result.stdout.split("\n").map((line) => line.trim());
    const ranges = lines
      .filter((line) => line.startsWith("(invalid_encoding "))
      .map((line) => line.slice("(invalid_encoding ".length).split(")")[0]);
    assert.deepEqual(ranges, [
      "[0, 1] - [0, 2]",
      "[1, 3] - [1, 4]",
      "[2, 2] - [2, 3]",
      "[3, 11] - [3, 12]",
      "[4, 4] - [4, 5]",
      "[5, 3] - [5, 4]",
      "[6, 1] - [6, 3]",
      "[7, 3] - [7, 4]",
      "[8, 3] - [8, 4]",
      "[9, 2] - [9, 3]",
      "[9, 7] - [9, 8]",
      "[9, 12] - [9, 13]",
      "[9, 24] - [9, 25]",
      "[10, 3] - [10, 4]",
      "[13, 3] - [13, 4]",
      "[15, 3] - [15, 4]",
      "[16, 13] - [16, 14]",
      "[16, 18] - [16, 19]",
      "[16, 23] - [16, 24]",
      "[17, 1] - [17, 2]",
      "[17, 5] - [17, 6]",
      "[17, 11] - [17, 12]",
      "[17, 15] - [17, 16]",
    ]);
    assert.deepEqual(
      lines.filter((line) => line.includes("(integer [17,")),
      [
        "row: (integer [17, 0] - [17, 3]",
        "column: (integer [17, 4] - [17, 7]",
        "row: (integer [17, 10] - [17, 13]",
        "column: (integer [17, 14] - [17, 17]",
      ],
    );
    assert.ok(lines.includes("field: (field_name [17, 20] - [17, 24])"));
    assert.ok(
      lines.some((line) =>
        line.startsWith("node: (node_type [17, 26] - [17, 30]"),
      ),
    );
    for (const kind of ["issue: (syntax_issue ", "(invalid_syntax "]) {
      assert.deepEqual(
        lines
          .filter((line) => line.startsWith(kind))
          .map((line) => line.slice(kind.length)),
        ranges,
      );
    }
  } finally {
    runner.close();
  }
});

test("an initial UTF-8 BOM hides the first header from CLI discovery but preserves its parser byte range", () => {
  const runner = createTreeSitter();
  try {
    copyFiles(["src", "tree-sitter.json", "queries"], runner.directory);
    const directory = join(runner.directory, "test", "corpus");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "header.txt");
    const source = "===\nTitle\n===\nx\n---\n(corpus (preamble))\n";
    for (const prefix of ["", "\ufeff"]) {
      writeFileSync(path, prefix + source);
      const discovery = runner.run(["test", "--json-summary"], {
        cwd: runner.directory,
      });
      assert.ifError(discovery.error);
      assert.equal(discovery.status, 0, discovery.stderr);
      assert.equal(
        JSON.parse(discovery.stdout).parse_stats.total_parses,
        prefix ? 0 : 1,
      );

      const parsed = runner.run(["parse", "--scope", "source.corpus", path]);
      assert.ifError(parsed.error);
      assert.equal(parsed.status, 0, parsed.stderr);
      const start = Buffer.byteLength(prefix);
      assert.equal(parsed.stdout.match(/\(test_case /g)?.length, 1);
      assert.ok(
        parsed.stdout.includes(
          `(header_delimiter [0, ${start}] - [0, ${start + 3}])`,
        ),
        parsed.stdout,
      );
      assert.ok(!parsed.stdout.includes("(syntax_issue "), parsed.stdout);
    }
  } finally {
    runner.close();
  }
});

test("only the initial BOM is omitted and an embedded NUL keeps the rest of its token", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const source = "\ufeff===\nNa\ufeffme\n===\na\0b\n---\n(n\0m)";
  const root = parser.parse(source).rootNode;
  assert.equal(root.startIndex, 1);
  assert.equal(root.endIndex, source.length);
  assert.equal(root.hasError, false);
  assert.equal(root.descendantsOfType("syntax_issue").length, 0);
  const entry = root.firstNamedChild;
  assert.equal(
    entry?.childForFieldName("header")?.childForFieldName("name")?.text,
    "Na\ufeffme",
  );
  assert.equal(entry?.childForFieldName("input")?.text, "a\0b");
  assert.equal(
    entry?.childForFieldName("expected")?.childForFieldName("type")?.text,
    "n\0m",
  );
});
