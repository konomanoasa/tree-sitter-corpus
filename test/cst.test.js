import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Corpus from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";
import {
  copyFiles,
  createTreeSitter,
  grammars,
} from "../scripts/tree-sitter.js";

const cliFiles = [
  "src",
  "tree-sitter.json",
  ...grammars[0].externalFiles,
  ...grammars[0].highlights,
];

test("header discovery and test names agree with the CLI across blank lines and attributes", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const runner = createTreeSitter();
  try {
    copyFiles(cliFiles, runner.directory);
    const directory = join(runner.directory, "test", "corpus");
    mkdirSync(directory, { recursive: true });
    const path = join(directory, "header.txt");
    const output = "(corpus (preamble))";
    for (const eol of ["\n", "\r\n"]) {
      for (const [lines, firstNames] of [
        [["A", "B"], [`A${eol}B`]],
        [["", "A"], []],
        [["A", " \t", "B"], []],
        [["A", ""], []],
        [["A", "　", ":language(corpus)"], []],
        [["A", ":language(corpus)", ""], ["A"]],
        [["A", ":language", ""], []],
        [["A", ":language(corpus", "", ":skip"], []],
        [["A", ":language(corpus) tail", ""], []],
        [["A", ":platform(", ":language(corpus)", ""], ["A"]],
        [[":language", "B"], ["B"]],
        [["A", ":language(foo", "B", ":platform(", "C"], [`A${eol}B${eol}C`]],
        [["A", ":language(corpus)", ":platform(", "B"], ["A"]],
        [["　"], []],
        [[], [""]],
        [[":language(corpus)"], [""]],
      ]) {
        const first = [
          "===",
          ...lines,
          "===",
          "one",
          "---",
          output,
          "",
          "",
        ].join(eol);
        const second = ["===", "Next", "===", "two", "---", output].join(eol);
        const source = first + second;
        const names = [...firstNames, "Next"];
        const root = parser.parse(source).rootNode;
        assert.equal(root.hasError, false, source);
        assert.deepEqual(root.descendantsOfType("syntax_issue"), [], source);
        assert.deepEqual(
          root.descendantsOfType("preamble").map((node) => node.text),
          firstNames.length ? [] : [first],
        );
        const entries = root.descendantsOfType("test_case");
        assert.deepEqual(
          entries.map((node) =>
            node
              .childForFieldName("header")
              ?.childrenForFieldName("name")
              .map((part) => part.text)
              .join(eol),
          ),
          names,
        );
        assert.deepEqual(
          entries.map((node) => node.childForFieldName("input")?.text),
          firstNames.length ? ["one", "two"] : ["two"],
        );
        for (const node of entries) {
          assert.equal(node.childForFieldName("divider")?.text, "---");
          assert.equal(node.childForFieldName("expected")?.text, output);
        }

        writeFileSync(path, source);
        const result = runner.run(["test", "--json-summary"], {
          cwd: runner.directory,
        });
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(
          JSON.parse(result.stdout).parse_results.flatMap((file) =>
            file.children.map((child) => child.name),
          ),
          names,
          source,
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
        ":language(a!b) !",
        "head!text",
        "===!",
        "x!!y",
        "---!",
        "; c!t",
        '(n!m (MISSING "x!x") !k!y: (child) !)',
        "===!",
        "Second",
        ":cst",
        "===!",
        "y",
        "---!",
        "0:0 - 0:1   f!d: w!d `s!s` !!",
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
      "[3, 15] - [3, 16]",
      "[4, 4] - [4, 5]",
      "[5, 3] - [5, 4]",
      "[6, 1] - [6, 3]",
      "[7, 3] - [7, 4]",
      "[8, 3] - [8, 4]",
      "[9, 2] - [9, 3]",
      "[9, 16] - [9, 17]",
      "[9, 21] - [9, 22]",
      "[9, 23] - [9, 24]",
      "[9, 35] - [9, 36]",
      "[10, 3] - [10, 4]",
      "[13, 3] - [13, 4]",
      "[15, 3] - [15, 4]",
      "[16, 13] - [16, 14]",
      "[16, 18] - [16, 19]",
      "[16, 23] - [16, 24]",
      "[16, 27] - [16, 29]",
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
    assert.ok(lines.includes("name: (field_name [9, 21] - [9, 25]"));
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

test("a decoding failure inside a child is not the issue of its owner", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const bad = "\ud800";
  const marked = `===${bad}\nT\n===${bad}\nx\n---${bad}\n`;
  const tree = "===\nT\n===\nx\n---\n";
  const row = "===\nT\n:cst\n===\nx\n---\n0:0 - 0:1 ";
  for (const [source, owner, expected] of [
    [`${bad}\n${tree}(a)`, "corpus"],
    [`${marked}(a)`, "header"],
    [`===${bad}\nT`, "header", ""],
    [`${marked}(a)`, "test_case"],
    [`${marked}(a) b`, "test_case", "b"],
    [`===\nT\n===\n${bad}\n---\n(a) b`, "test_case", "b"],
    [`${tree}(MISSING "${bad}")`, "s_expression"],
    [`${tree}(MISSING "${bad}" b)`, "s_expression", "b"],
    [`${tree}(a '${bad}')`, "unexpected_child_symbol"],
    [`${tree}(a "${bad}`, "incomplete_syntax"],
    [`${tree}(a "${bad}\n)`, "invalid_syntax"],
    [`${row}MISSING: "${bad}"`, "cst_entry"],
    [`${row}'${bad}'`, "invalid_cst_text"],
    [`${row}a \`${bad}`, "incomplete_syntax"],
    [`${row}a \`${bad}\n`, "invalid_syntax"],
    [`===\nT\n:language(a) b${bad}`, "incomplete_syntax"],
    [`===\nT\n:language(a) b${bad}\n`, "invalid_syntax"],
  ]) {
    const root = parser.parse(source).rootNode;
    const [node] = root.type === owner ? [root] : root.descendantsOfType(owner);
    assert.equal(node.childForFieldName("issue")?.text, expected, source);
  }
});

test("delimiter suffixes compare UTF-8 decoding failures by position and count", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "suffix.txt");
    const data = Buffer.from(
      [
        "===\xff",
        "T",
        "===\xfe",
        "x",
        "----\xfe\xfe",
        "----\xef\xbf\xbd",
        "----\xfeX",
        "---\xfe",
        "(a)",
      ].join("\n"),
      "latin1",
    );
    writeFileSync(path, data);
    const result = runner.run(["parse", "--scope", "source.corpus", path]);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(
      result.stdout.match(
        /\((?:header_delimiter|input|divider|invalid_encoding) [^\n)]+/g,
      ),
      [
        "(header_delimiter [0, 0] - [0, 4]",
        "(invalid_encoding [0, 3] - [0, 4]",
        "(header_delimiter [2, 0] - [2, 4]",
        "(invalid_encoding [2, 3] - [2, 4]",
        "(input [3, 0] - [6, 6]",
        "(invalid_encoding [4, 4] - [4, 6]",
        "(invalid_encoding [6, 4] - [6, 5]",
        "(divider [7, 0] - [7, 4]",
        "(invalid_encoding [7, 3] - [7, 4]",
      ],
    );
  } finally {
    runner.close();
  }
});

test("a decoding failure joins the name it touches and otherwise keeps the later lexemes in their roles", () => {
  const runner = createTreeSitter();
  try {
    const path = join(runner.directory, "encoding.txt");
    for (const [attribute, type, outputs] of [
      [
        ":cst\n",
        "cst_output",
        [
          [
            "===\n0:0 - 0:1 a!b",
            "issue: (syntax_issue (incomplete_syntax (invalid_cst_text))) (cst_entry start: (position) end: (position) node: (node_type (text_fragment) ! (text_fragment)))",
          ],
          [
            "!: - :!1 a",
            "(cst_entry start: (position row: (integer !) issue: (syntax_issue (invalid_syntax (missing_position_column)))) end: (position issue: (syntax_issue (invalid_syntax (missing_position_row))) column: (integer ! (text_fragment))) node: (node_type))",
          ],
          [
            "0:0 ! 0:1 a",
            "(cst_entry start: (position) ! end: (position) node: (node_type))",
          ],
          [
            "0:0 !-0:1 a",
            "(cst_entry start: (position) ! end: (position) node: (node_type))",
          ],
          ["0:0 - ! a", "(cst_entry start: (position) ! node: (node_type))"],
          [
            "0:0 ! ! - ! ! :1 a",
            "(cst_entry start: (position) ! ! ! ! end: (position issue: (syntax_issue (invalid_syntax (missing_position_row))) column: (integer)) node: (node_type))",
          ],
          [
            "0:0 - !a",
            "(cst_entry start: (position) issue: (syntax_issue (invalid_syntax (missing_end_position))) node: (node_type ! (text_fragment)))",
          ],
          [
            "0:0 - 0:1 ! f: ! •! a ! `x`",
            "(cst_entry start: (position) end: (position) ! field: (field_name) ! error: (error_marker) ! node: (node_type) ! text: (source_text (quote) (text_fragment) (quote)))",
          ],
          [
            "0:0 - 0:1 ! : ! !",
            "(cst_entry start: (position) end: (position) field: (field_name !) ! node: (node_type !))",
          ],
          [
            '0:0 - 0:1 MISSING: ! ")"',
            "(cst_entry start: (position) end: (position) missing: (missing_marker) ! node: (quoted_symbol (quote) (text_fragment) (quote)))",
          ],
          [
            "0:0 - 0:1 f: MISSING: !\n0:0 - 0:1 f: MISSING : !",
            "(cst_entry start: (position) end: (position) field: (field_name) node: (node_type) issue: (syntax_issue (invalid_syntax (invalid_cst_text))) !) (cst_entry start: (position) end: (position) field: (field_name) node: (node_type) issue: (syntax_issue (incomplete_syntax (invalid_cst_text))) !)",
          ],
          [
            '0:0 - 0:0 MISSING: "x\n!y"\n1:0 - 1:1 next',
            "(cst_entry start: (position) end: (position) missing: (missing_marker) node: (quoted_symbol (quote) (text_fragment) ! (text_fragment) (quote))) (cst_entry start: (position) end: (position) node: (node_type))",
          ],
          [
            "0:0 - 0:1 'a!b' `x`",
            "(cst_entry start: (position) end: (position) issue: (syntax_issue (invalid_syntax (invalid_cst_text (quoted_symbol (quote) (text_fragment) ! (text_fragment) (quote))))) text: (source_text (quote) (text_fragment) (quote)))",
          ],
          [
            "! 0:0 - 0:1 a",
            "! (cst_entry start: (position) end: (position) node: (node_type))",
          ],
          [
            "0 ! : ! 1 - 2 !:! ! 3 f ! !: a",
            "(cst_entry start: (position row: (integer) ! ! column: (integer)) end: (position row: (integer) ! ! ! column: (integer)) field: (field_name) ! ! node: (node_type))",
          ],
          [
            '0: ! - :!0 MISSING ! : ")"',
            "(cst_entry start: (position row: (integer) column: (integer !)) end: (position issue: (syntax_issue (invalid_syntax (missing_position_row))) column: (integer ! (text_fragment))) missing: (missing_marker) ! node: (quoted_symbol (quote) (text_fragment) (quote)))",
          ],
          [
            '0:0 - 0:0 MISSING: "x\n1 ! : ! 2 - :!a',
            "(cst_entry start: (position) end: (position) missing: (missing_marker) issue: (syntax_issue (invalid_syntax (unclosed_quoted_symbol)))) (cst_entry start: (position row: (integer) ! ! column: (integer)) issue: (syntax_issue (invalid_syntax (missing_end_position))) issue: (syntax_issue (invalid_syntax (missing_field_name))) node: (node_type ! (text_fragment)))",
          ],
          [
            ":!a\n0:!a\n0 !",
            "issue: (syntax_issue (invalid_syntax (invalid_cst_text))) ! issue: (syntax_issue (invalid_syntax (invalid_cst_text))) (cst_entry start: (position row: (integer) issue: (syntax_issue (invalid_syntax (missing_position_column)))) issue: (syntax_issue (invalid_syntax (missing_range_separator))) issue: (syntax_issue (invalid_syntax (missing_end_position))) node: (node_type ! (text_fragment))) (cst_entry start: (position row: (integer) issue: (syntax_issue (incomplete_syntax (missing_position_separator)))) ! issue: (syntax_issue (incomplete_syntax (missing_cst_node))))",
          ],
        ],
      ],
      [
        "",
        "s_expression",
        [
          [
            "(a ! b: ! (c))",
            "type: (node_type) ! (field_child name: (field_name) ! child: (s_expression type: (node_type)))",
          ],
          [
            "(a ! : !)",
            "type: (node_type) (field_child name: (field_name !) !)",
          ],
          ["(! (a))", "type: (node_type !) (s_expression type: (node_type))"],
          [
            "(MISSING ! ')')",
            "type: (node_type) ! symbol: (quoted_symbol (quote) (text_fragment) (quote))",
          ],
          [
            '(a "b!c" (d))',
            "type: (node_type) issue: (syntax_issue (invalid_syntax (unexpected_child_symbol (quoted_symbol (quote) (text_fragment) ! (text_fragment) (quote))))) (s_expression type: (node_type))",
          ],
          [
            "(a b!c",
            "type: (node_type) issue: (syntax_issue (incomplete_syntax (unexpected_child_symbol (node_type (text_fragment) ! (text_fragment))))) issue: (syntax_issue (incomplete_syntax (missing_node_close)))",
          ],
          [
            "(a\n ! ; b )\n (c))",
            "type: (node_type) ! (comment (comment_text)) (s_expression type: (node_type))",
          ],
        ],
      ],
    ]) {
      for (const [output, tree] of outputs) {
        const data = Buffer.from(`===\nT\n${attribute}===\nx\n---\n${output}`);
        for (let index = 0; index < data.length; index++)
          if (data[index] === 33) data[index] = 255;
        writeFileSync(path, data);
        const result = runner.run([
          "parse",
          "--scope",
          "source.corpus",
          "--no-ranges",
          path,
        ]);
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        const actual = result.stdout
          .replace(/\s+/g, " ")
          .replaceAll(
            "(position row: (integer) column: (integer))",
            "(position)",
          )
          .replaceAll(
            "issue: (syntax_issue (invalid_syntax (invalid_encoding)))",
            "!",
          )
          .split("expected: ")[1];
        assert.equal(actual, `(${type} ${tree}))) `, output);
      }
    }
  } finally {
    runner.close();
  }
});

test("an initial UTF-8 BOM hides the first header from CLI discovery but preserves its parser byte range", () => {
  const runner = createTreeSitter();
  try {
    copyFiles(cliFiles, runner.directory);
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

test("quoted CST symbols and source text separate delimiters and escaped backticks", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const root = parser.parse(
    '===\nT\n:cst\n===\nabc\n---\n0:0 - 0:3 "abc"\n0:0 - 0:3 word `a\\`b`\n',
  ).rootNode;
  assert.equal(root.hasError, false);
  assert.deepEqual(
    root
      .descendantsOfType(["quoted_symbol", "source_text"])
      .map((n) => n.children.map((child) => child.text)),
    [
      ['"', "abc", '"'],
      ["`", "a", "\\`", "b", "`"],
    ],
  );
});

test("only the four control character spellings in UNEXPECTED produce escape leaves in recovery symbols", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const sexp = "===\nT\n===\nx\n---\n";
  const cst = "===\nT\n:cst\n===\nx\n---\n";
  for (const [source, type, text] of [
    [`${sexp}(MISSING "a\\")`, "text_fragment", "a\\"],
    [`${sexp}(MISSING "\\\\")`, "text_fragment", "\\\\"],
    [`${sexp}(MISSING "\\n")`, "text_fragment", "\\n"],
    [`${cst}0:0 - 0:0 MISSING: "a\\"`, "text_fragment", "a\\"],
    [`${cst}0:0 - 0:0 MISSING: "\\\\"`, "text_fragment", "\\\\"],
    [`${cst}0:0 - 0:0 MISSING: "b\\\n"`, "text_fragment", "b\\\n"],
    [`${cst}0:0 - 0:0 MISSING: "b\\\r\n"`, "text_fragment", "b\\\r\n"],
    [`${sexp}(UNEXPECTED '\\n')`, "escape", "\\n"],
    [`${sexp}(UNEXPECTED '\\r')`, "escape", "\\r"],
    [`${sexp}(UNEXPECTED '\\t')`, "escape", "\\t"],
    [`${sexp}(UNEXPECTED '\\0')`, "escape", "\\0"],
    [`${sexp}(UNEXPECTED '\\')`, "text_fragment", "\\"],
    [`${sexp}(UNEXPECTED '\\\\')`, "text_fragment", "\\\\"],
    [`${sexp}(UNEXPECTED '\\b')`, "text_fragment", "\\b"],
    [`${sexp}(UNEXPECTED 'a\\n')`, "text_fragment", "a\\n"],
    [`${sexp}(UNEXPECTED "\\n")`, "text_fragment", "\\n"],
  ]) {
    const root = parser.parse(source).rootNode;
    assert.equal(root.hasError, false, source);
    assert.deepEqual(root.descendantsOfType("syntax_issue"), [], source);
    const [symbol] = root.descendantsOfType("quoted_symbol");
    assert.deepEqual(
      symbol.children.map((child) => child.type),
      ["quote", type, "quote"],
      source,
    );
    assert.equal(symbol.child(1)?.text, text, source);
  }
});

test("a decoding failure splits a missing symbol after the literal backslash", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const root = parser.parse(
    '===\nT\n===\nx\n---\n(MISSING "a\\\ud800b")',
  ).rootNode;
  assert.equal(root.hasError, false);
  const [symbol] = root.descendantsOfType("quoted_symbol");
  assert.deepEqual(
    symbol.children.map((child) => [child.type, child.text]),
    [
      ["quote", '"'],
      ["text_fragment", "a\\"],
      ["syntax_issue", "\ud800"],
      ["text_fragment", "b"],
      ["quote", '"'],
    ],
  );
  assert.equal(symbol.descendantsOfType("invalid_encoding").length, 1);
});

test("a UTF-16 buffer boundary that splits a character leaves every lexeme and issue unchanged", () => {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  function spans(node) {
    return [node.startIndex, node.endIndex, node.children.map(spans)];
  }
  const sexp = "===\nT\n===\nx\n---\n";
  const cst = "===\nT\n:cst\n===\nabc\n---\n";
  for (const { source, leaf } of [
    { source: `${cst}0:0 - 0:3 word \`a😀\\\`b\`\n`, leaf: "a😀" },
    { source: `${sexp}(a 😀)\n`, leaf: "😀" },
    { source: `${sexp}(a (MISSING 😀))\n`, leaf: "😀" },
    { source: `${sexp}(a\n  😀 ; c\n)\n`, leaf: "😀" },
    { source: `${sexp}(a)\n😀\n`, leaf: "😀" },
    { source: `${cst}0:0 - 0:3 a 😀\n`, leaf: "😀" },
    { source: `${cst}0:0 😀 - 0:3 a\n`, leaf: "😀" },
    { source: "===\nT\n:language(a) 😀\n===\nx\n---\n(a)\n", leaf: "😀" },
  ]) {
    const expected = parser.parse(source).rootNode;
    assert.equal(expected.hasError, false, source);
    const index = source.indexOf("😀");
    assert.equal(expected.descendantForIndex(index, index + 2).text, leaf);
    for (let bufferSize = 2; bufferSize <= index + 2; bufferSize++) {
      const root = parser.parse(source, null, { bufferSize }).rootNode;
      const message = `${source} ${bufferSize}`;
      assert.equal(root.toString(), expected.toString(), message);
      assert.deepEqual(spans(root), spans(expected), message);
    }
  }
});
