import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { copyFiles, createTreeSitter } from "../scripts/tree-sitter.js";
import { cases, cliFiles, createParser } from "./support/parser.js";

test("header discovery and test names agree with the CLI across blank lines and attributes", () => {
  const parser = createParser();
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
        [["A", ":fails"], [`A${eol}:fails`]],
        [["A", ":fails", ""], []],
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

test("quoted CST symbols and source text separate delimiters and escaped backticks", () => {
  const parser = createParser();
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
  const parser = createParser();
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

test("a case preserves the input through the last longest matching divider", () => {
  for (const [body, expected, divider] of [
    ["a\n---\nb\n------", "a\n---\nb", "------"],
    ["a\n---\nb\n---", "a\n---\nb", "---"],
    ["\n a \n\n---", "\n a \n", "---"],
    ["a\r\nb\r\n---", "a\r\nb", "---"],
    ["---", undefined, "---"],
  ]) {
    const source = `===\nWords\n=====\n${body}\n(root name: (word))`;
    const [node] = cases(source);
    assert.equal(
      node.childForFieldName("header")?.childForFieldName("name")?.text,
      "Words",
    );
    assert.equal(node.childForFieldName("input")?.text, expected);
    assert.equal(node.childForFieldName("divider")?.text, divider);
    assert.equal(
      node
        .childForFieldName("expected")
        ?.lastNamedChild?.childForFieldName("name")?.text,
      "name",
    );
  }
});

test("test names and header text retain inner whitespace and leave their margins in the header", () => {
  for (const newline of ["\n", "\r\n"]) {
    const title = ["First  ", "　Second"].join(newline);
    const prefix = `===${newline} \t　`;
    const note = "Note\t　here";
    const source =
      prefix +
      title +
      ["\t ", ":skip", " \t　", `　${note} \t　`, "===", "x", "---"].join(
        newline,
      );
    const [entry] = cases(source);
    const header = entry.childForFieldName("header");
    assert.ok(header);
    const name = header.childForFieldName("name");
    assert.ok(name);
    assert.equal(name.text, title);
    assert.deepEqual(
      [name.startIndex, name.endIndex],
      [prefix.length, prefix.length + title.length],
    );
    assert.equal(header.childForFieldName("attribute")?.text, ":skip");
    const start = source.indexOf(note);
    assert.deepEqual(
      header
        .descendantsOfType("header_text")
        .map((node) => [node.text, node.startIndex, node.endIndex]),
      [[note, start, start + note.length]],
    );
    assert.deepEqual(entry.descendantsOfType("syntax_issue"), []);
  }
});

test("a rejected header inside the body stays in the input before the next valid case", () => {
  const input = "start\n===|\nBad\n\n:cst\n===|\n\nfinish";
  const entries = cases(
    `===|\nFirst\n===|\n${input}\n-----|\n(r)\n===|\nNext\n===|\ny\n---|\n(n)`,
  );
  assert.deepEqual(
    entries.map((entry) => [
      entry.childForFieldName("input")?.text,
      entry.childForFieldName("expected")?.text,
    ]),
    [
      [input, "(r)"],
      ["y", "(n)"],
    ],
  );
});

test("a blank final line keeps the first header open until a line break rejects it", () => {
  for (const [source, name] of [
    ["===\n \t"],
    ["===\nName\n　", "Name"],
    ["===\r\nName\r\n \r", "Name"],
  ]) {
    const [entry] = cases(source);
    assert.equal(
      entry.childForFieldName("header")?.childForFieldName("name")?.text,
      name,
    );
    const issues = entry.descendantsOfType("syntax_issue");
    assert.deepEqual(
      issues.map((issue) => [issue.parent?.type, issue.toString()]),
      [["header", "(syntax_issue (incomplete_syntax (missing_header_close)))"]],
    );
    assert.equal(issues[0].startIndex, source.length);
    const [repaired] = cases(`${source}Title\n===\nx\n---\n(r)`);
    assert.deepEqual(repaired.descendantsOfType("syntax_issue"), []);
    assert.deepEqual(cases(`${source}\n`), []);
  }
});

test("an unclosed header at EOF follows the preamble that holds rejected candidates", () => {
  for (const suffix of ["", "X"]) {
    const rejected = `===${suffix}\nFirst\n\n===${suffix}\n \nnote\n`;
    const [entry, ...others] = cases(`${rejected}===${suffix}\nLast`);
    assert.deepEqual(others, []);
    assert.equal(entry.previousNamedSibling?.type, "preamble");
    assert.equal(entry.previousNamedSibling?.text, rejected);
    assert.equal(
      entry.childForFieldName("header")?.childForFieldName("name")?.text,
      "Last",
    );
    assert.deepEqual(
      entry.descendantsOfType("syntax_issue").map((issue) => issue.toString()),
      ["(syntax_issue (incomplete_syntax (missing_header_close)))"],
    );
  }
});

test("only matching suffixed markers delimit the input and comparison restarts at the next case", () => {
  const source =
    "===|\nOne\n===|\na\n--------\n===\nb\n---|\n(one)\n===|\nTwo\n===|\nc\n---------|\n(two)";
  const nodes = cases(source);
  assert.deepEqual(
    nodes.map((n) => n.childForFieldName("input")?.text),
    ["a\n--------\n===\nb", "c"],
  );
  assert.deepEqual(
    nodes.map((n) => n.childForFieldName("divider")?.text),
    ["---|", "---------|"],
  );
});

test("a nonempty header suffix selects its cases throughout the file", () => {
  const part = (suffix, name) =>
    `===${suffix}\n${name}\n===${suffix}\nx\n---${suffix}\n(${name})\n`;
  const preamble = part("", "bare");
  const [first, second] = cases(
    preamble + part("X", "first") + part("Y", "other") + part("X", "second"),
  );
  assert.equal(first.parent?.firstNamedChild?.text, preamble);
  assert.equal(
    first.childForFieldName("header")?.childForFieldName("name")?.text,
    "first",
  );
  assert.equal(
    second.childForFieldName("header")?.childForFieldName("name")?.text,
    "second",
  );
  assert.equal(first.parent?.namedChildCount, 3);
});

test("attributes remain ordered and the expected format belongs to its case", () => {
  const source =
    "===\nFirst\n:skip\n:fail-fast\n:language(a)\n:language(b)\n:platform(x)\n:platform(y)\n:cst\n===\na\n---\n0:0 - 0:1   root\n0:0 - 0:1     name: word `a`\n===\nSecond\n:error\n===\nx\n---\n===\nThird\n===\ny\n---\n(ERROR)";
  const [first, second, third] = cases(source);
  const attrs = first
    .childForFieldName("header")
    ?.childrenForFieldName("attribute");
  assert.ok(attrs);
  assert.deepEqual(
    attrs.map((n) => n.childForFieldName("name")?.text),
    [
      "skip",
      "fail-fast",
      "language",
      "language",
      "platform",
      "platform",
      "cst",
    ],
  );
  assert.deepEqual(
    attrs.map((n) => n.childForFieldName("argument")?.text).filter(Boolean),
    ["a", "b", "x", "y"],
  );
  const rows = first.childForFieldName("expected")?.namedChildren;
  assert.ok(rows);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].childForFieldName("field")?.text, "name");
  assert.equal(rows[1].childForFieldName("text")?.text, "`a`");
  assert.equal(second.childForFieldName("expected"), null);
  assert.equal(
    third.childForFieldName("expected")?.childForFieldName("type")?.text,
    "ERROR",
  );
});

test("missing constructs retain their owner and distinguish EOF from a closed boundary", () => {
  const header = "===\nT\n===\n";
  for (const [source, owner, outcome, reason, at] of [
    [
      `${header}x`,
      "test_case",
      "incomplete_syntax",
      "missing_divider",
      header.length + 1,
    ],
    [
      `${header}x\n---`,
      "test_case",
      "incomplete_syntax",
      "missing_expected_output",
      header.length + 5,
    ],
    [
      `${header}x\n---\n(r`,
      "s_expression",
      "incomplete_syntax",
      "missing_node_close",
      header.length + 8,
    ],
    ["===\nName", "header", "incomplete_syntax", "missing_header_close", 8],
    [
      "===-X\nT\n===-X\nx",
      "test_case",
      "invalid_syntax",
      "missing_divider",
      15,
    ],
    [
      `${header}x\n===\nNext\n===\ny\n---\n(n)`,
      "test_case",
      "invalid_syntax",
      "missing_divider",
      header.length + 2,
    ],
  ]) {
    const [entry] = cases(source);
    const issues = entry.descendantsOfType("syntax_issue");
    assert.equal(issues.length, 1, `Issues in ${source}`);
    const [issue] = issues;
    assert.equal(issue.parent?.type, owner);
    assert.equal(issue.parent?.childForFieldName("issue")?.id, issue.id);
    assert.equal(issue.firstNamedChild?.type, outcome);
    assert.equal(issue.firstNamedChild?.firstNamedChild?.type, reason);
    assert.deepEqual([issue.startIndex, issue.endIndex], [at, at]);
  }
});

test("appending to an unfinished spelling resolves its issue without changing earlier input", () => {
  function check(prefix, owner, reason, examples) {
    for (const [text, append, ...spellings] of examples) {
      const source = prefix + text;
      const [entry] = cases(source);
      const problems = entry.descendantsOfType(reason);
      assert.deepEqual(
        problems.map((node) => node.text),
        spellings,
        source,
      );
      for (const problem of problems) {
        assert.equal(problem.parent?.type, "incomplete_syntax", source);
        const issue = problem.parent?.parent;
        assert.equal(issue?.parent?.type, owner, source);
        assert.equal(issue?.text, problem.text, source);
      }
      const repaired = cases(source + append);
      assert.ok(repaired.length, source);
      for (const node of repaired)
        assert.equal(node.descendantsOfType("syntax_issue").length, 0, source);
    }
  }
  const header = "===\nT\n";
  const output = `${header}===\nx\n---\n`;
  const cst = `${header}:cst\n===\nx\n---\n`;
  const marked = "===XY\nT\n===XY\nx\n----XY\n";
  check(output, "s_expression", "unexpected_child_symbol", [
    ["(a b", ": (c))", "b"],
    ["(a b \r\n ; note", "\n: (c))", "b"],
    ['(MISSING "x" y z', '")', "y", "z"],
    [`(UNEXPECTED 'x' ; "y"`, "')", ";", '"y"'],
    ['(MISSING "x" ":" z', '")', '":"', "z"],
  ]);
  check(header, "attribute", "unexpected_attribute_text", [
    [":language(x) tail", ")\n===\nx\n---\n(r)", "tail"],
    [":platform(x) tail \t", ")\n===\nx\n---\n(r)", "tail"],
  ]);
  check(output, "test_case", "unexpected_output", [["-", "--\n(r)", "-"]]);
  check(marked, "test_case", "unexpected_output", [
    ["----X", "Y\n(r)", "----X"],
    ["(a)\n==", "=XY\nNext\n===XY\ny\n---XY\n(b)", "=="],
    ["(a)\n===XY\nNext\n  ", "Title\n===XY\ny\n---XY\n(b)", "===XY", "Next"],
  ]);
  check(cst, "cst_output", "invalid_cst_text", [
    ["--", "-\n0:0 - 0:1 word", "--"],
    ['0:0 - 0:0 MISSING: "x"\ntail', '"', "tail"],
  ]);
  check(cst, "cst_entry", "invalid_cst_text", [
    ['0:0 - 0:0 MISSING: "x" tail', '"', "tail"],
  ]);
  check(output, "quoted_symbol", "missing_quote_close", [
    ['(MISSING "x', '")', ""],
    ["(UNEXPECTED '\\n", "')", ""],
  ]);
  check(cst, "quoted_symbol", "missing_quote_close", [
    ['0:0 - 0:1 "a\\', '""', ""],
  ]);
  check(cst, "source_text", "missing_quote_close", [
    ["0:0 - 0:1 a `b", "`", ""],
  ]);
});

test("closed constructs and fragments that cannot become the selected marker stay invalid", () => {
  const header = "===\nT\n";
  const output = `${header}===\nx\n---\n`;
  const marked = "===XY\nT\n===XY\nx\n----XY\n";
  for (const [source, reason, spelling] of [
    [`${output}(a b)\n-`, "unexpected_child_symbol", "b"],
    [`${output}(a b (c)`, "unexpected_child_symbol", "b"],
    [`${output}(a "b"`, "unexpected_child_symbol", '"b"'],
    [`${output}(MISSING "x" y "a" )" z`, "unexpected_child_symbol", "y"],
    [`${header}:language(x) tail\r\n`, "unexpected_attribute_text", "tail"],
    [`${output}junk`, "unexpected_output", "junk"],
    [`${output} -`, "unexpected_output", "-"],
    [`${output}-\r`, "unexpected_output", "-"],
    [`${output}(a)\n===\nTitle\n\n`, "unexpected_output", "==="],
    [`${marked}---X`, "unexpected_output", "---X"],
    [`${marked}----Z`, "unexpected_output", "----Z"],
    [
      `${header}:cst\n===\nx\n---\n0:0 - 0:0 MISSING: "x" tail\n1:0 - 1:0 node`,
      "invalid_cst_text",
      "tail",
    ],
  ]) {
    const [problem] = cases(source)[0].descendantsOfType(reason);
    assert.ok(problem, source);
    assert.equal(problem.parent?.type, "invalid_syntax", source);
    assert.equal(problem.text, spelling, source);
  }
});

test("an unfinished next header leaves its lines incomplete inside an open expected tree", () => {
  const source = '===\nT\n===\nx\n---\n(a ;\n===\nName "quoted" ; field: (b)';
  for (const [end, outcome] of [
    ["", "incomplete_syntax"],
    ["\n\n", "invalid_syntax"],
  ]) {
    const [entry] = cases(source + end);
    assert.deepEqual(
      entry
        .descendantsOfType("unexpected_child_symbol")
        .map((problem) => [problem.text, problem.parent?.type]),
      [
        [";", "invalid_syntax"],
        ["===", outcome],
        ["Name", outcome],
        ['"quoted"', outcome],
        [";", outcome],
      ],
    );
    assert.equal(entry.descendantsOfType("field_name")[0]?.text, "field");
  }
});

test("a pending header covers nested issues in both expected output formats", () => {
  for (const { output, title, reasons } of [
    {
      output: "===\nx\n---\n(a)",
      title: 'Call (r : () f:) (MISSING "x\nNext)',
      reasons: [
        "unexpected_output",
        "unexpected_output",
        "extra_expected_tree",
        "missing_field_name",
        "missing_node_type",
        "missing_field_child",
        "extra_expected_tree",
        "missing_quote_close",
        "unexpected_child_symbol",
      ],
    },
    {
      output: "===\nx\n---\n(a)",
      title: "Call\n---\n(b) (c)",
      reasons: ["extra_expected_tree"],
    },
    {
      output: ":cst\n===\nx\n---\n0:0 - 0:1 a",
      title: "0:\n:3 - 0:1 : x\n1:0 - 1:1 `x\n2:0 - 2:1 MISSING: 'abc'",
      reasons: [
        "invalid_cst_text",
        "missing_position_column",
        "missing_range_separator",
        "missing_end_position",
        "missing_cst_node",
        "missing_position_row",
        "missing_field_name",
        "missing_quote_close",
        "invalid_cst_text",
      ],
    },
  ]) {
    const source = `===\nT\n${output}\n===\n${title}`;
    for (const [tail, outcome] of [
      ["", "incomplete_syntax"],
      ["\n\n", "invalid_syntax"],
    ]) {
      const [entry] = cases(source + tail);
      assert.deepEqual(
        entry
          .descendantsOfType("syntax_issue")
          .map((issue) => [
            issue.firstNamedChild?.type,
            issue.firstNamedChild?.firstNamedChild?.type,
          ]),
        reasons.map((reason) => [outcome, reason]),
      );
    }
    const [first, next] = cases(`${source}\n===\ny\n---\n(b)`);
    assert.deepEqual(first.descendantsOfType("syntax_issue"), []);
    assert.equal(next.descendantsOfType("test_name")[0]?.text, title);
  }
});

test("a closed missing symbol that can grow to EOF keeps the problems after it incomplete", () => {
  const source =
    "===\nRows\n:cst\n===\nx\n---\n0:0 - 0:0 MISSING: \"x\" `open\n1\n:2 :\n3: 'y'";
  const reasons = [
    "missing_quote_close",
    "missing_position_separator",
    "missing_range_separator",
    "missing_end_position",
    "missing_cst_node",
    "missing_position_row",
    "missing_range_separator",
    "missing_end_position",
    "missing_field_name",
    "missing_cst_node",
    "missing_position_column",
    "missing_range_separator",
    "missing_end_position",
    "invalid_cst_text",
  ];
  for (const [end, outcome] of [
    ["", "incomplete_syntax"],
    ["\n4:0 - 4:1 next", "invalid_syntax"],
  ]) {
    const [entry] = cases(source + end);
    assert.deepEqual(
      entry
        .descendantsOfType("syntax_issue")
        .map((issue) => [
          issue.firstNamedChild?.type,
          issue.firstNamedChild?.firstNamedChild?.type,
        ]),
      reasons.map((reason) => [outcome, reason]),
    );
  }
  const [repaired] = cases(`${source}"`);
  assert.deepEqual(repaired.descendantsOfType("syntax_issue"), []);
});

test("text after a single-quoted missing symbol stays incomplete until its line ends", () => {
  const source = "===\nRows\n:cst\n===\nx\n---\n0:0 - 0:0 MISSING: 'x' tail";
  for (const [end, expected] of [
    ["", { "'x'": "invalid_syntax", tail: "incomplete_syntax" }],
    ["\n", { "'x'": "invalid_syntax", tail: "invalid_syntax" }],
    ["'", { "'x' tail'": "invalid_syntax" }],
  ]) {
    const [entry] = cases(source + end);
    const issues = entry.descendantsOfType("syntax_issue");
    assert.deepEqual(
      Object.fromEntries(
        issues.map((issue) => [issue.text, issue.firstNamedChild?.type]),
      ),
      expected,
    );
  }
});

test("a pending header leaves earlier extra trees and missing field children invalid", () => {
  const source = "===\nT\n===\nx\n---\n(a) (before f:\n===\nCall (simple)";
  for (const tail of ["", "\n===\ny\n---\n(b)"]) {
    const [entry] = cases(source + tail);
    for (const reason of ["extra_expected_tree", "missing_field_child"]) {
      const [problem] = entry.descendantsOfType(reason);
      assert.equal(problem.parent?.type, "invalid_syntax", reason);
    }
  }
});

test("a printed symbol ends at its first spaced quote when no later quote closes it", () => {
  for (const [output, symbol, ...children] of [
    ['(MISSING "")" x)', '"")"', "x"],
    ['(MISSING "x" y (a "b"))', '"x"', "y", '"b"'],
    ['(MISSING "x" y ( a"b"))', '"x"', "y", '"b"'],
    ['(MISSING "x" y (a (b) "c"))', '"x"', "y", '"c"'],
  ]) {
    const [entry] = cases(`===\nT\n===\nx\n---\n${output}\n`);
    const tree = entry.childForFieldName("expected");
    assert.equal(tree?.text, output);
    assert.equal(tree.childForFieldName("symbol")?.text, symbol);
    assert.deepEqual(
      entry.descendantsOfType("syntax_issue").map((issue) => issue.text),
      children,
    );
  }
  const [unclosed] = cases('===\nT\n===\nx\n---\n(MISSING ""("x\n');
  const symbol = unclosed.descendantsOfType("quoted_symbol")[0];
  assert.equal(symbol?.text, '""("x');
  assert.equal(
    symbol.descendantsOfType("missing_quote_close")[0]?.startIndex,
    symbol.endIndex,
  );
});

test("attribute arguments retain internal parentheses and spaces through the last closing parenthesis", () => {
  const [entry] = cases(
    "===\nParams\n:language(a)b)\n:platform( x(y )\n:language(ok)  a tail \t\n===\nx\n---\n(r)",
  );
  const attrs = entry
    .childForFieldName("header")
    ?.childrenForFieldName("attribute");
  assert.ok(attrs);
  assert.deepEqual(
    attrs.map((attr) => attr.childForFieldName("argument")?.text),
    ["a)b", " x(y ", "ok"],
  );
  assert.equal(attrs[2].text, ":language(ok)  a tail");
  const issue = attrs[2].childForFieldName("issue");
  assert.equal(issue?.text, "a tail");
  assert.equal(
    issue?.firstNamedChild?.firstNamedChild?.type,
    "unexpected_attribute_text",
  );
});

test("language and platform retain written arguments when parentheses or values are omitted", () => {
  for (const eol of ["\n", "\r\n"]) {
    for (const name of ["language", "platform"]) {
      const lines = [
        `:${name} \t`,
        `:${name}() \t`,
        `:${name}(`,
        `:${name}(probe \t`,
        `:${name}( \t`,
      ];
      const [entry] = cases(
        ["===", "A", ...lines, "===", "x", "---", "(r)"].join(eol),
      );
      assert.deepEqual(entry.descendantsOfType("syntax_issue"), []);
      const attrs = entry.descendantsOfType("attribute");
      assert.deepEqual(
        attrs.map((attr) => attr.text),
        [
          `:${name}`,
          `:${name}()`,
          `:${name}(`,
          `:${name}(probe \t`,
          `:${name}( \t`,
        ],
      );
      assert.deepEqual(
        attrs.map((attr) => attr.childForFieldName("argument")?.text),
        [undefined, undefined, undefined, "probe \t", " \t"],
      );
    }
  }
});

test("incomplete expected nodes retain their child, field and printed symbol context", () => {
  for (const [output, owner, outcome, reason, spelling] of [
    ["((leaf))", "s_expression", "invalid_syntax", "missing_node_type", ""],
    ["(r : (word))", "field_child", "invalid_syntax", "missing_field_name", ""],
    ["(r ;)", "s_expression", "invalid_syntax", "unexpected_child_symbol", ";"],
    [
      '(r (MISSING "x" y) (MISSING "z"))',
      "s_expression",
      "invalid_syntax",
      "unexpected_child_symbol",
      "y",
    ],
    ['("a")', "s_expression", "invalid_syntax", "missing_node_type", ""],
    [
      '(MISSING "x',
      "quoted_symbol",
      "incomplete_syntax",
      "missing_quote_close",
      "",
    ],
  ]) {
    const [entry] = cases(`===\nExpected\n===\nx\n---\n${output}`);
    const problem = entry.descendantsOfType(reason)[0];
    assert.ok(problem, output);
    assert.equal(problem.text, spelling);
    assert.equal(problem.parent?.type, outcome);
    const issue = problem.parent?.parent;
    assert.equal(issue?.type, "syntax_issue");
    assert.equal(issue?.parent?.type, owner);
    assert.ok(
      issue.parent
        .childrenForFieldName("issue")
        .some((child) => child.id === issue.id),
    );
  }
});

test("flag attributes retain their effect and attached text without an argument or issue", () => {
  const [disabled, checked, displayed] = cases(
    [
      "===",
      "Disabled",
      ":skipper(no)",
      ":skip ()",
      ":skip(no)",
      "===",
      "x",
      "---",
      "===",
      "Checked",
      ":error(",
      "===",
      "y",
      "---",
      "===",
      "Displayed",
      ":fail-fast()",
      ":cst(bad) tail \t",
      "===",
      "z",
      "---",
      "0:0 - 0:1 word",
    ].join("\n"),
  );
  assert.equal(
    disabled.childForFieldName("header")?.childForFieldName("name")?.text,
    "Disabled\n:skipper(no)\n:skip ()",
  );
  for (const entry of [disabled, checked]) {
    assert.equal(entry.childForFieldName("expected"), null);
    assert.equal(entry.childForFieldName("issue"), null);
  }
  assert.equal(displayed.childForFieldName("expected")?.type, "cst_output");
  const attrs = [disabled, checked, displayed].flatMap((entry) =>
    entry.descendantsOfType("attribute"),
  );
  assert.deepEqual(
    attrs.map((attr) => [
      attr.text,
      ...attr.namedChildren.map((child) => [child.type, child.text]),
    ]),
    [
      [":skip(no)", ["attribute_name", "skip"], ["text_fragment", "(no)"]],
      [":error(", ["attribute_name", "error"], ["text_fragment", "("]],
      [
        ":fail-fast()",
        ["attribute_name", "fail-fast"],
        ["text_fragment", "()"],
      ],
      [
        ":cst(bad) tail",
        ["attribute_name", "cst"],
        ["text_fragment", "(bad) tail"],
      ],
    ],
  );
  for (const attr of attrs) {
    assert.equal(attr.childForFieldName("argument"), null);
    assert.deepEqual(attr.descendantsOfType("syntax_issue"), []);
  }
});

test("escaped quotes in unexpected S-expression children leave the next child intact", () => {
  const output = String.raw`(r "a\\\"b" 'c\\' (next))`;
  const [entry] = cases(`===\nChildren\n===\nx\n---\n${output}`);
  assert.deepEqual(
    entry.descendantsOfType("syntax_issue").map((issue) => {
      const reason = issue.firstNamedChild?.firstNamedChild;
      return [reason?.type, reason?.firstNamedChild?.text];
    }),
    [
      ["unexpected_child_symbol", String.raw`"a\\\"b"`],
      ["unexpected_child_symbol", String.raw`'c\\'`],
    ],
  );
  assert.equal(entry.descendantsOfType("s_expression")[1]?.text, "(next)");
});

test("ordinary node names and printed recovery symbols keep their spelling and fields", () => {
  for (const { output, symbol, fields } of [
    { output: "(UNEXPECTED)" },
    { output: "(MISSING first: (x) second: (y))", fields: ["first", "second"] },
    { output: "(UNEXPECTED ''')", symbol: "'''" },
    { output: String.raw`(UNEXPECTED '\')`, symbol: String.raw`'\'` },
    { output: '(MISSING """)', symbol: '"""' },
    { output: '(MISSING "a" b")', symbol: '"a" b"' },
    { output: String.raw`(MISSING "\")`, symbol: String.raw`"\"` },
    { output: '(MISSING "")")', symbol: '"")"' },
    { output: '(MISSING "" (")', symbol: '"" ("' },
    { output: '(MISSING "" `")', symbol: '"" `"' },
  ]) {
    const [entry] = cases(`===\nSymbols\n===\nx\n---\n${output}`);
    const tree = entry.childForFieldName("expected");
    assert.ok(tree);
    assert.deepEqual(tree.descendantsOfType("syntax_issue"), [], output);
    assert.equal(tree.childForFieldName("symbol")?.text, symbol);
    assert.deepEqual(
      tree.descendantsOfType("field_name").map((n) => n.text),
      fields ?? [],
    );
  }
});

test("digits after UNEXPECTED are a code point unless a colon makes them a field name", () => {
  for (const [output, type, text, field] of [
    ["(UNEXPECTED 233)", "integer", "233"],
    ["(UNEXPECTED 233 (a))", "integer", "233"],
    ["(UNEXPECTED 2x)", "node_type", "2x"],
    ["(MISSING 233)", "node_type", "233"],
    ["(UNEXPECTED 233\n; note\n: (a))", undefined, undefined, "233"],
  ]) {
    const [entry] = cases(`===\nCharacters\n===\nx\n---\n${output}`);
    const tree = entry.childForFieldName("expected");
    assert.deepEqual(tree?.descendantsOfType("syntax_issue"), [], output);
    const symbol = tree.childForFieldName("symbol");
    assert.deepEqual([symbol?.type, symbol?.text], [type, text], output);
    assert.equal(tree.descendantsOfType("field_name")[0]?.text, field, output);
  }
});

test("a missing field value leaves the next field and the following case intact", () => {
  const [first, next] = cases(
    "===\nA\n===\nx\n---\n(r first: second: (ok))\n===\nB\n===\ny\n---\n(b)",
  );
  const fields = first.descendantsOfType("field_child");
  assert.equal(fields.length, 2);
  assert.equal(fields[0].childForFieldName("name")?.text, "first");
  const issue = fields[0].childForFieldName("issue");
  assert.equal(
    issue?.firstNamedChild?.firstNamedChild?.type,
    "missing_field_child",
  );
  assert.equal(issue?.startIndex, fields[1].startIndex);
  assert.equal(issue?.endIndex, fields[1].startIndex);
  assert.equal(fields[1].childForFieldName("name")?.text, "second");
  assert.equal(fields[1].childForFieldName("child")?.text, "(ok)");
  assert.equal(next.childForFieldName("expected")?.text, "(b)");
});

test("ordinary and missing CST symbols use distinct closing quote rules after backslashes", () => {
  const rows = [
    '0:0 - 0:1   "\\"" `x`',
    '0:1 - 0:2   "\\\\" `y`',
    "0:2 - 0:3   'a\\'b' `z`",
    String.raw`0:3 - 0:4   "\"`,
    String.raw`0:4 - 0:4   MISSING: "\"`,
  ];
  const [entry] = cases(`===\nQuotes\n:cst\n===\nx\n---\n${rows.join("\n")}`);
  assert.deepEqual(
    entry
      .descendantsOfType("cst_entry")
      .map((row) => [
        row.childForFieldName("node")?.text,
        row.childForFieldName("text")?.text,
      ]),
    [
      [String.raw`"\""`, "`x`"],
      [String.raw`"\\"`, "`y`"],
      [undefined, "`z`"],
      [String.raw`"\"`, undefined],
      [String.raw`"\"`, undefined],
    ],
  );
  assert.deepEqual(
    entry
      .descendantsOfType("syntax_issue")
      .map((issue) => [
        issue.firstNamedChild?.firstNamedChild?.type,
        issue.text,
      ]),
    [
      ["invalid_cst_text", String.raw`'a\'b'`],
      ["missing_quote_close", ""],
    ],
  );
});

test("CST distinguishes a node or field named MISSING from a printed missing marker", () => {
  const rows = [
    ["0:0 - 0:1   MISSING `m`", undefined, undefined, "MISSING"],
    ["0:0 - 0:1   name: MISSING", "name", undefined, "MISSING"],
    ["0:0 - 0:1   MISSING: label", "MISSING", undefined, "label"],
    ["0:0 - 0:1   MISSING : label", "MISSING", undefined, "label"],
    ['0:1 - 0:1   MISSING: MISSING: """', "MISSING", "MISSING", '"""'],
    ['0:1 - 0:1   MISSING: "");"', undefined, "MISSING", '"");"'],
    ['0:1 - 0:1   MISSING : "");"', undefined, "MISSING", '"");"'],
    ['0:1 - 0:1   MISSING: "" `"', undefined, "MISSING", '"" `"'],
    [
      '0:1 - 0:1   op: MISSING: "x"\r\n\n  1:2"',
      "op",
      "MISSING",
      '"x"\r\n\n  1:2"',
    ],
    [
      '0:1 - 0:1   MISSING: "\n1 - 2:3\n: - 2:3\n1 2:3 - \n1:2 3 -"',
      undefined,
      "MISSING",
      '"\n1 - 2:3\n: - 2:3\n1 2:3 - \n1:2 3 -"',
    ],
    ['  0:1 - 0:2   "+"', undefined, undefined, '"+"'],
  ];
  const [entry] = cases(
    `===\nPrinted\n:cst\n===\nx\n---\n${rows.map(([line]) => line).join("\n")}`,
  );
  assert.deepEqual(entry.descendantsOfType("syntax_issue"), []);
  assert.deepEqual(
    entry
      .descendantsOfType("cst_entry")
      .map((n) =>
        ["field", "missing", "node"].map(
          (field) => n.childForFieldName(field)?.text,
        ),
      ),
    rows.map((row) => row.slice(1)),
  );
});

test("an unclosed missing symbol stops before the next coordinate or case and stays incomplete at EOF", () => {
  const prefix = "===X\nRows\n:cst\n===X\nx\n---X\n0:0 - 0:0 MISSING: ";
  const symbol = '"x\r\ny';
  for (const [suffix, outcome, next, ...reasons] of [
    ['\r\n  1:0 - 1:1 ")"', "invalid_syntax", '")"'],
    ['\n  1: - 1:1 "y"', "invalid_syntax", '"y"', "missing_position_column"],
    ['\n  :1 - 1:1 "y"', "invalid_syntax", '"y"', "missing_position_row"],
    ['\n===X\nNext "\n===X\ny\n---X\n(next)', "invalid_syntax", "(next)"],
    ["", "incomplete_syntax", undefined],
  ]) {
    const [entry, following] = cases(prefix + symbol + suffix);
    const [row, later] = entry.descendantsOfType("cst_entry");
    const node = row.childForFieldName("node");
    assert.equal(node?.text, symbol, suffix);
    const issue = node.childForFieldName("issue");
    assert.equal(issue?.firstNamedChild?.type, outcome, suffix);
    assert.deepEqual(
      [issue?.startIndex, issue?.endIndex],
      [node.endIndex, node.endIndex],
      suffix,
    );
    assert.deepEqual(
      entry
        .descendantsOfType("syntax_issue")
        .map((n) => n.firstNamedChild?.firstNamedChild?.type),
      ["missing_quote_close", ...reasons],
      suffix,
    );
    assert.equal(
      later?.childForFieldName("node")?.text ??
        following?.childForFieldName("expected")?.text,
      next,
    );
  }
});

test("a missing CST row number leaves the column and the following node in place", () => {
  for (const [line, field, column, node] of [
    ["0:0 - :1 a", "end", "1", "a"],
    ["  :　12 - 3:4 name: b", "start", "12", "b"],
  ]) {
    const [entry] = cases(`===\nRows\n:cst\n===\nx\n---\n${line}`);
    const [row] = entry.descendantsOfType("cst_entry");
    assert.equal(row.childForFieldName("node")?.text, node);
    const position = row.childForFieldName(field);
    assert.ok(position);
    assert.equal(position.childForFieldName("row"), null);
    assert.equal(position.childForFieldName("column")?.text, column);
    const colon = position.child(1);
    assert.equal(colon?.type, ":");
    const issue = position.childForFieldName("issue");
    assert.ok(issue);
    assert.equal(entry.descendantsOfType("syntax_issue").length, 1);
    const outcome = issue.firstNamedChild;
    assert.equal(outcome?.type, "invalid_syntax");
    const reason = outcome.firstNamedChild;
    assert.equal(reason?.type, "missing_position_row");
    for (const part of [issue, outcome, reason]) {
      assert.equal(part.startIndex, colon.startIndex);
      assert.equal(part.endIndex, colon.startIndex);
    }
  }
});

test("the CST display preserves recovery markers and confines an incomplete coordinate to its own line", () => {
  const source =
    '===\nCST\n:cst\n===\nx\n---\n0:0 - 0:1   entry: •value\n0:1 - 0:1   MISSING: ")"\n0:\n1:0 - 1:1   word `x`\n1:0 - 1:1     `x`';
  const [entry] = cases(source);
  const output = entry.childForFieldName("expected");
  assert.ok(output);
  const [error, missing, partial, following, continuation] =
    output.namedChildren;
  assert.equal(error.childForFieldName("field")?.text, "entry");
  assert.equal(error.childForFieldName("error")?.text, "•");
  assert.equal(missing.childForFieldName("missing")?.text, "MISSING");
  const coordinate = partial.childForFieldName("start");
  assert.equal(coordinate?.childForFieldName("row")?.text, "0");
  assert.equal(
    coordinate?.childForFieldName("issue")?.firstNamedChild?.firstNamedChild
      ?.type,
    "missing_position_column",
  );
  assert.equal(following.childForFieldName("text")?.text, "`x`");
  assert.equal(continuation.childForFieldName("text")?.text, "`x`");
  assert.equal(continuation.childForFieldName("node"), null);
});

test("a divider consumes its full hyphen run before comparing the suffix", () => {
  for (const [suffix, candidate, body, separator] of [
    ["X", "----X", "a", "----X"],
    ["-X", "----X", "a\n----X\n(root)", undefined],
    ["-", "----", "a\n----\n(root)", undefined],
  ]) {
    const [entry] = cases(
      `===${suffix}\nOne\n===${suffix}\na\n${candidate}\n(root)`,
    );
    assert.equal(entry.childForFieldName("input")?.text, body);
    assert.equal(entry.childForFieldName("divider")?.text, separator);
    assert.equal(
      entry.descendantsOfType("missing_divider").length,
      separator ? 0 : 1,
    );
  }
});

test("delimiter ranges exclude trailing CRs and preserve CRs inside suffixes and source text", () => {
  for (const suffix of ["", "X", "X\rY"]) {
    const open = `===${suffix}`;
    const close = `====${suffix}`;
    const divider = `-----${suffix}`;
    const input = "a\rb\r\r\nc\r";
    const name = "One\rTwo";
    const [entry] = cases(
      `${open}\r\r\n${name}\n${close}\r\r\r\n${input}\r\n${divider}\r\r\n(root)`,
    );
    assert.deepEqual(
      entry.descendantsOfType("header_delimiter").map((n) => n.text),
      [open, close],
    );
    assert.equal(entry.descendantsOfType("test_name")[0]?.text, name);
    assert.equal(entry.childForFieldName("divider")?.text, divider);
    assert.equal(entry.childForFieldName("input")?.text, input);
    assert.equal(entry.childForFieldName("expected")?.text, "(root)");
    assert.deepEqual(entry.descendantsOfType("syntax_issue"), []);
    for (const tail of ["\r", "\r\r"]) {
      const [optional] = cases(
        `${open}\nT\n:skip\n${close}\nx\n${divider}${tail}`,
      );
      assert.equal(optional.childForFieldName("divider")?.text, divider);
      assert.deepEqual(optional.descendantsOfType("syntax_issue"), []);
      const [partial] = cases(`${open}\nT\n${close}${tail}`);
      assert.deepEqual(
        partial.descendantsOfType("header_delimiter").map((n) => n.text),
        [open, close],
      );
    }
  }
});

test("invalid CST row content stays on its line and later cases retain their expected tree", () => {
  const lines = [
    "0:0 - 1:0 (",
    "0:0 - 1:0 f: word `x` :",
    "0:0 - 1:0 : node",
    "0:0 - 1:0 g: `y`",
    "0:0 - 1:0 `\\`` `z`",
    "junk 5:0 - :1 midline",
    " ; note",
    "　2:0 - 2:1 final",
  ];
  const [first, next] = cases(
    `===\nRows\n:cst\n===\nx\n---\n${lines.join("\n")}\n===\nNext\n===\ny\n---\n(next)`,
  );
  const output = first.childForFieldName("expected");
  assert.ok(output);
  const rows = output.descendantsOfType("cst_entry");
  assert.deepEqual(
    rows.map((row) => row.text),
    [...lines.slice(0, 5), lines[7].trimStart()],
  );
  assert.deepEqual(
    rows.map((row) =>
      ["node", "text"].map((field) => row.childForFieldName(field)?.text),
    ),
    [
      [undefined, undefined],
      ["word", "`x`"],
      ["node", undefined],
      [undefined, "`y`"],
      [undefined, "`\\``"],
      ["final", undefined],
    ],
  );
  assert.deepEqual(
    rows.flatMap((row) =>
      row
        .childrenForFieldName("issue")
        .map((issue) => [
          issue.firstNamedChild?.firstNamedChild?.type,
          issue.text,
          issue.startPosition.column,
        ]),
    ),
    [
      ["invalid_cst_text", "(", 10],
      ["invalid_cst_text", ":", 22],
      ["missing_field_name", "", 10],
      ["missing_cst_node", "", 13],
      ["invalid_cst_text", "`z`", 15],
    ],
  );
  assert.deepEqual(
    output.childrenForFieldName("issue").map((issue) => issue.text),
    ["junk", "5:0", "-", ":1", "midline", ";", "note"],
  );
  assert.equal(next.childForFieldName("expected")?.text, "(next)");
});

test("a skipped case can omit its expected output before the next header", () => {
  const [skipped, active] = cases(
    "===\nDisabled\n:skip\n===\na\n---\n===\nActive\n===\nb\n---\n(b)",
  );
  assert.equal(skipped.childForFieldName("expected"), null);
  assert.equal(skipped.childForFieldName("issue"), null);
  assert.equal(active.childForFieldName("expected")?.text, "(b)");
});

test("spacing between tokens preserves S-expression and CST structure", () => {
  const leaf = "(s_expression type: (node_type))";
  const position = "(position row: (integer) column: (integer))";
  for (const output of [
    "(root (a) (b) name: (word))",
    "( root (a)(b) name:(word))",
    "(root (a) (b) name : (word))",
  ]) {
    const [entry] = cases(`===\nTree\n===\nx\n---\n${output}`);
    assert.deepEqual(entry.descendantsOfType("syntax_issue"), [], output);
    assert.equal(
      entry.childForFieldName("expected")?.toString(),
      `(s_expression type: (node_type) ${leaf} ${leaf} (field_child name: (field_name) child: ${leaf}))`,
      output,
    );
  }
  for (const output of ["0:1 - 0:2 •a", "0 : 1 - 0 : 2 • a", "0:1-0:2 • a"]) {
    const [entry] = cases(`===\nRow\n:cst\n===\nx\n---\n${output}`);
    assert.deepEqual(entry.descendantsOfType("syntax_issue"), [], output);
    assert.equal(
      entry.childForFieldName("expected")?.toString(),
      `(cst_output (cst_entry start: ${position} end: ${position} error: (error_marker) node: (node_type)))`,
      output,
    );
  }
});

test("spacing does not hide an extra root or a missing coordinate column", () => {
  for (const gap of ["", " "]) {
    const entries = cases(
      `===\nTree\n===\nx\n---\n(a)${gap}(b)\n===\nRow\n:cst\n===\nx\n---\n0:${gap}- 0:2 •a`,
    );
    assert.deepEqual(
      entries.map((entry) =>
        entry
          .descendantsOfType("invalid_syntax")
          .map((issue) => issue.firstNamedChild?.type),
      ),
      [["extra_expected_tree"], ["missing_position_column"]],
    );
  }
});

test("Unicode whitespace separates attributes, comments, and children while input and arguments keep their text", () => {
  for (const space of [
    "\v",
    "\f",
    "\u0085",
    "\u00a0",
    "\u2003",
    "\u200a",
    "\u2028",
    "\u3000",
  ]) {
    const [active, skipped] = cases(
      [
        "===",
        "Spaces",
        `${space}:language(a${space}b)${space}`,
        "===",
        `${space}x${space}`,
        "---",
        `(root${space}f:${space}(leaf)`,
        `${space}; note`,
        ")",
        "===",
        "Disabled",
        `${space}:skip${space}`,
        "===",
        "x",
        "---",
      ].join("\n"),
    );
    assert.deepEqual(active.descendantsOfType("syntax_issue"), []);
    assert.deepEqual(skipped.descendantsOfType("syntax_issue"), []);
    assert.equal(
      active.descendantsOfType("attribute")[0]?.text,
      `:language(a${space}b)`,
    );
    assert.equal(skipped.descendantsOfType("attribute")[0]?.text, ":skip");
    assert.equal(active.childForFieldName("input")?.text, `${space}x${space}`);
    assert.equal(
      active.descendantsOfType("attribute_argument")[0]?.text,
      `a${space}b`,
    );
    assert.equal(active.descendantsOfType("field_name")[0]?.text, "f");
    assert.equal(active.descendantsOfType("comment")[0]?.text, "; note");
    assert.equal(skipped.descendantsOfType("attribute_name")[0]?.text, "skip");
  }
});

test("a lone CR stays inside a physical line while CRLF terminates a damaged spelling", () => {
  const [symbols, display, skipped] = cases(
    [
      "===",
      "Symbols",
      "\r:language(a\rb)",
      "===",
      "x",
      "---",
      '(MISSING "a\rb")',
      "===",
      "Rows",
      ":cst",
      "===",
      "y",
      "---",
      "\r0:0 - 0:2 label:\rword `a\rb`",
      "0:0 - 0:2 word `open",
      "0:2 - 0:2 f:",
      "0:2 - 0:3 next",
      "===",
      "Skip",
      ":skip\r ",
      "===",
      "z",
      "---",
    ].join("\r\n"),
  );
  assert.equal(
    symbols.descendantsOfType("attribute_argument")[0]?.text,
    "a\rb",
  );
  assert.equal(
    symbols.childForFieldName("expected")?.childForFieldName("symbol")?.text,
    '"a\rb"',
  );
  assert.deepEqual(symbols.descendantsOfType("syntax_issue"), []);
  const [first, damaged, emptyField, next] =
    display.descendantsOfType("cst_entry");
  assert.equal(first.childForFieldName("node")?.text, "word");
  assert.equal(first.childForFieldName("text")?.text, "`a\rb`");
  assert.equal(damaged.childForFieldName("text")?.text, "`open");
  assert.equal(damaged.descendantsOfType("missing_quote_close").length, 1);
  const missing = emptyField.descendantsOfType("missing_cst_node")[0];
  assert.ok(missing);
  assert.deepEqual(missing.startPosition, { row: 15, column: 12 });
  assert.equal(missing.startIndex, missing.endIndex);
  assert.equal(next.childForFieldName("node")?.text, "next");
  assert.equal(skipped.descendantsOfType("attribute")[0]?.text, ":skip");
  assert.equal(skipped.descendantsOfType("attribute_name")[0]?.text, "skip");
  assert.deepEqual(skipped.descendantsOfType("syntax_issue"), []);
});
