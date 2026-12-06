import assert from "node:assert/strict";
import { test } from "node:test";
import Corpus from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";

function cases(source) {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  const root = parser.parse(source).rootNode;
  assert.equal(root.hasError, false, root.toString());
  return root.namedChildren.filter((n) => n.type === "test_case");
}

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

test("multiline test names retain inner whitespace and leave their margins in the header", () => {
  for (const newline of ["\n", "\r\n"]) {
    const title = ["First  ", "", "　Second"].join(newline);
    const prefix = ["===", " \t", "　"].join(newline);
    const source =
      prefix + title + ["\t ", "　", ":skip", "===", "x", "---"].join(newline);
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
    assert.deepEqual(entry.descendantsOfType("syntax_issue"), []);
  }
});

test("a whitespace-only name is missing at the first attribute or closing delimiter", () => {
  for (const boundary of [":skip\n===", "==="]) {
    const prefix = "===\n　\n \t\n";
    const [entry] = cases(`${prefix}${boundary}\nx\n---\n(r)`);
    const header = entry.childForFieldName("header");
    assert.ok(header);
    assert.equal(header.childForFieldName("name"), null);
    const [reason] = header.descendantsOfType("missing_test_name");
    assert.ok(reason);
    assert.deepEqual(
      [reason.startIndex, reason.endIndex],
      [prefix.length, prefix.length],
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
      "===\n===\nx\n---\n(r)",
      "header",
      "invalid_syntax",
      "missing_test_name",
      4,
    ],
    [
      "===\nT\n:language(a\n===\nx\n---\n(r)",
      "attribute",
      "invalid_syntax",
      "missing_attribute_close",
      17,
    ],
    [
      "===\nT\n:platform()\n===\nx\n---\n(r)",
      "attribute",
      "invalid_syntax",
      "missing_attribute_argument",
      16,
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

test("attribute arguments retain internal parentheses and spaces through the last closing parenthesis", () => {
  const [entry] = cases(
    "===\nParams\n:language(a)b)\n:platform( x(y )\n:language(ok) tail\n===\nx\n---\n(r)",
  );
  const attrs = entry
    .childForFieldName("header")
    ?.childrenForFieldName("attribute");
  assert.ok(attrs);
  assert.deepEqual(
    attrs.map((attr) => attr.childForFieldName("argument")?.text),
    ["a)b", " x(y ", "ok"],
  );
  const issue = attrs[2].childForFieldName("issue");
  assert.equal(issue?.text, "tail");
  assert.equal(
    issue?.firstNamedChild?.firstNamedChild?.type,
    "unexpected_attribute_text",
  );
});

test("incomplete expected nodes retain their child, field and printed symbol context", () => {
  for (const [output, owner, outcome, reason, spelling] of [
    ["((leaf))", "s_expression", "invalid_syntax", "missing_node_type", ""],
    ["(r : (word))", "field_child", "invalid_syntax", "missing_field_name", ""],
    ["(r ;)", "s_expression", "invalid_syntax", "unexpected_child_symbol", ";"],
    ['("a")', "s_expression", "invalid_syntax", "missing_node_type", ""],
    [
      '(MISSING "x',
      "s_expression",
      "incomplete_syntax",
      "unclosed_quoted_symbol",
      '"x',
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

test("flag attributes retain their effect and diagnose text starting at an attached parenthesis", () => {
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
      ":cst(bad) tail",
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
    attrs.map((attr) => {
      const problem = attr.childForFieldName("issue");
      return [
        attr.childForFieldName("name")?.text,
        problem?.firstNamedChild?.firstNamedChild?.type,
        problem?.text,
      ];
    }),
    [
      ["skip", "unexpected_attribute_text", "(no)"],
      ["error", "unexpected_attribute_text", "("],
      ["fail-fast", "unexpected_attribute_text", "()"],
      ["cst", "unexpected_attribute_text", "(bad) tail"],
    ],
  );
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

test("CST distinguishes a node or field named MISSING from a printed missing marker", () => {
  const rows = [
    ["0:0 - 0:1   MISSING `m`", undefined, undefined, "MISSING"],
    ["0:0 - 0:1   name: MISSING", "name", undefined, "MISSING"],
    ["0:0 - 0:1   MISSING: label `l`", "MISSING", undefined, "label"],
    ['0:1 - 0:1   MISSING: MISSING: """', "MISSING", "MISSING", '"""'],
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

test("a hyphen beginning a common suffix remains part of the delimiter", () => {
  const [entry] = cases("===-X\nOne\n===-X\na\n----X\n(root)");
  assert.equal(entry.childForFieldName("input")?.text, "a");
  assert.equal(entry.childForFieldName("divider")?.text, "----X");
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
    "junk 5:0 - 8:1 midline",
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
    [...lines.slice(0, 3), lines[4].trimStart()],
  );
  assert.deepEqual(
    rows.map((row) => row.childForFieldName("node")?.text),
    [undefined, "word", "node", "final"],
  );
  assert.deepEqual(
    rows.flatMap((row) =>
      row
        .childrenForFieldName("issue")
        .map((issue) => [
          issue.firstNamedChild?.firstNamedChild?.type,
          issue.text,
        ]),
    ),
    [
      ["invalid_cst_text", "("],
      ["invalid_cst_text", ":"],
      ["missing_field_name", ""],
    ],
  );
  assert.deepEqual(
    output.childrenForFieldName("issue").map((issue) => issue.text),
    ["junk", "5:0", "-", "8:1", "midline"],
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

test("Unicode whitespace separates attributes, comments, and children while input and arguments keep their text", () => {
  for (const space of ["\u0085", "\u00a0", "\u2003", "\u2028", "\u3000"]) {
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
  assert.equal(
    damaged.descendantsOfType("unclosed_source_text")[0]?.text,
    "`open",
  );
  const missing = emptyField.descendantsOfType("missing_cst_node")[0];
  assert.ok(missing);
  assert.deepEqual(missing.startPosition, { row: 15, column: 12 });
  assert.equal(missing.startIndex, missing.endIndex);
  assert.equal(next.childForFieldName("node")?.text, "next");
  assert.equal(skipped.descendantsOfType("attribute_name")[0]?.text, "skip");
  assert.deepEqual(skipped.descendantsOfType("syntax_issue"), []);
});
