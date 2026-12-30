import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { createTreeSitter } from "../scripts/tree-sitter.js";
import { snapshot } from "./support/cst.js";
import { createParser } from "./support/parser.js";

function point(source, index) {
  const lines = source.slice(0, index).split("\n");
  return { row: lines.length - 1, column: lines.at(-1).length };
}

function checkHistory(initial, changes, verify) {
  const parser = createParser();
  let source = initial;
  let tree = parser.parse(source);
  for (const [i, [startIndex, remove, insert]] of changes.entries()) {
    const oldEndIndex = startIndex + remove.length;
    const newEndIndex = startIndex + insert.length;
    assert.equal(source.slice(startIndex, oldEndIndex), remove);
    const next =
      source.slice(0, startIndex) + insert + source.slice(oldEndIndex);
    tree.edit({
      startIndex,
      oldEndIndex,
      newEndIndex,
      startPosition: point(source, startIndex),
      oldEndPosition: point(source, oldEndIndex),
      newEndPosition: point(next, newEndIndex),
    });
    const previous = tree;
    tree = parser.parse(next, previous);
    const fresh = parser.parse(next);
    assert.deepEqual(
      snapshot(tree.rootNode),
      snapshot(fresh.rootNode),
      `edit ${i + 1}: ${JSON.stringify(next)}`,
    );
    verify(tree.rootNode, i, previous);
    source = next;
  }
}

test("terminating and reopening an unfinished spelling changes its outcome in place", () => {
  const header = "===X\nT\n";
  const output = `${header}===X\nx\n---X\n`;
  for (const [initial, end, reason, text] of [
    [`${output}(a b`, ")", "unexpected_child_symbol", "b"],
    [`${header}:language(x) tail`, "\n", "unexpected_attribute_text", "tail"],
    [`${output}-`, "\n", "unexpected_output", "-"],
    [`${output}(MISSING "x`, "\n", "missing_quote_close", ""],
    [
      `${header}:cst\n===X\nx\n---X\n0:0 - 0:0 MISSING: "x" tail`,
      "\n1:0 - 1:1 word",
      "invalid_cst_text",
      "tail",
    ],
  ]) {
    checkHistory(
      initial,
      [
        [initial.length, "", end],
        [initial.length, end, ""],
      ],
      (root, i) => {
        assert.equal(root.hasError, false, initial);
        const [problem] = root.descendantsOfType(reason);
        assert.equal(problem?.text, text, initial);
        assert.equal(
          problem.parent?.type,
          i === 0 ? "invalid_syntax" : "incomplete_syntax",
          initial,
        );
      },
    );
  }
});

test("finishing or rejecting a header changes the status of a parenthesized title", () => {
  const initial = "===X\nFirst\n===X\nx\n---X\n(a)\n===X\nCall (simple)";
  const end = "\n===X\ny\n---X\n(b)";
  const at = initial.length;
  checkHistory(
    initial,
    [
      [at, "", end],
      [at, end, ""],
      [at, "", "\n\n"],
      [at, "\n\n", ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const issues = root.descendantsOfType("syntax_issue");
      if (i === 0) {
        assert.deepEqual(issues, []);
        assert.deepEqual(
          root.descendantsOfType("test_name").map((name) => name.text),
          ["First", "Call (simple)"],
        );
        return;
      }
      const outcome = i === 2 ? "invalid_syntax" : "incomplete_syntax";
      assert.deepEqual(
        issues.map((issue) => [
          issue.text,
          issue.firstNamedChild?.type,
          issue.firstNamedChild?.firstNamedChild?.type,
        ]),
        [
          ["===X", outcome, "unexpected_output"],
          ["Call", outcome, "unexpected_output"],
          ["(simple)", outcome, "extra_expected_tree"],
        ],
      );
      assert.equal(issues[2].descendantsOfType("node_type")[0]?.text, "simple");
    },
  );
});

test("completing a header replaces an output issue with a distinct attribute issue at the same byte", () => {
  const initial = "===\nT\n===\nx\n---\n(a)\n===\n:language()b\n";
  const end = "===\ny\n---\n(next)";
  const at = initial.indexOf("b");
  checkHistory(
    initial,
    [
      [initial.length, "", end],
      [initial.length, end, ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const issues = root
        .descendantsOfType("syntax_issue")
        .filter((issue) => issue.startIndex === at);
      assert.equal(issues.length, 1);
      const [issue] = issues;
      assert.equal(issue.text, "b");
      assert.deepEqual(
        [
          issue.parent?.type,
          issue.firstNamedChild?.type,
          issue.firstNamedChild?.firstNamedChild?.type,
        ],
        i === 0
          ? ["attribute", "invalid_syntax", "unexpected_attribute_text"]
          : ["test_case", "incomplete_syntax", "unexpected_output"],
      );
    },
  );
});

test("appending and removing a trailing equals line with CR keeps the preceding case", () => {
  const source = "===\nTitle\n===\nx\n---\n(root)";
  const tail = "\n===\r";
  checkHistory(
    source,
    [
      [source.length, "", tail],
      [source.length, tail, ""],
    ],
    (root) => {
      assert.equal(root.hasError, false);
      assert.equal(root.namedChildCount, 1);
      const entry = root.firstNamedChild;
      assert.equal(entry?.type, "test_case");
      assert.equal(entry.childForFieldName("input")?.text, "x");
      assert.equal(entry.childForFieldName("divider")?.text, "---");
      assert.equal(entry.childForFieldName("expected")?.text, "(root)");
    },
  );
});

test("blanking and restoring a title line removes and restores its case before the next header", () => {
  const initial =
    "===\n  First  \n  Last  \n===\nx\n---\n(r)\n\n===\nNext\n===\ny\n---\n(n)";
  const at = initial.indexOf("First");
  checkHistory(
    initial,
    [
      [at, "First", ""],
      [at, "", "First"],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      assert.deepEqual(
        root.descendantsOfType("test_name").map((name) => name.text),
        i === 0 ? ["Next"] : ["First  \n  Last", "Next"],
      );
      assert.equal(root.descendantsOfType("preamble").length, i === 0 ? 1 : 0);
    },
  );
});

test("closing and reopening a language argument switches later name lines to header text and back", () => {
  const initial = "===X\nA\n:language(corpus \t\n B  \n C \n===X\nx\n---X\n(r)";
  const at = initial.indexOf(" \t");
  checkHistory(
    initial,
    [
      [at, "", ")"],
      [at, ")", ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const [header] = root.descendantsOfType("header");
      const attr = header.childForFieldName("attribute");
      assert.equal(
        attr?.text,
        i === 0 ? ":language(corpus)" : ":language(corpus \t",
      );
      assert.equal(
        attr.childForFieldName("argument")?.text,
        i === 0 ? "corpus" : "corpus \t",
      );
      assert.deepEqual(
        header.childrenForFieldName("name").map((part) => part.text),
        i === 0 ? ["A"] : ["A", "B  \n C"],
      );
      assert.deepEqual(
        header.descendantsOfType("header_text").map((part) => part.text),
        i === 0 ? ["B", "C"] : [],
      );
    },
  );
});

test("changing the longest candidate moves the input boundary in both directions", () => {
  const initial = "===\nWords\n===\na\n---\nb\n------\n(root)";
  const at = initial.indexOf("---") + 3;
  checkHistory(
    initial,
    [
      [at, "", "----"],
      [at, "----", ""],
    ],
    (root, i) => {
      const entry = root.firstNamedChild;
      assert.equal(entry?.type, "test_case");
      assert.equal(
        entry.childForFieldName("input")?.text,
        i === 0 ? "a" : "a\n---\nb",
      );
      assert.equal(
        entry.childForFieldName("divider")?.text,
        i === 0 ? "-------" : "------",
      );
    },
  );
});

test("deleting and restoring a close preserves the following case and the issue owner", () => {
  const initial =
    "===\nOne\n===\nx\n---\n(root (leaf))\n===\nTwo\n===\ny\n---\n(next)";
  const at = initial.indexOf("))") + 1;
  checkHistory(
    initial,
    [
      [at, ")", ""],
      [at, "", ")"],
    ],
    (root, i) => {
      assert.equal(root.namedChildCount, 2);
      const [first, second] = root.namedChildren;
      assert.equal(
        second.childForFieldName("header")?.childForFieldName("name")?.text,
        "Two",
      );
      const issue = first
        .childForFieldName("expected")
        ?.childForFieldName("issue");
      if (i === 0) {
        assert.equal(issue?.firstNamedChild?.type, "invalid_syntax");
        assert.equal(
          issue?.firstNamedChild?.firstNamedChild?.type,
          "missing_node_close",
        );
        assert.equal(issue.startIndex, second.startIndex);
        assert.equal(issue.endIndex, issue.startIndex);
      } else {
        assert.equal(issue, null);
        assert.equal(root.hasError, false);
      }
    },
  );
});

test("removing an expected tree before a semicolon makes the rest of the line a comment and restoring it undoes that", () => {
  const initial = "===X\nT\n===X\nx\n---X\n(r\n(a) ; note\n)";
  const at = initial.indexOf("(a) ");
  checkHistory(
    initial,
    [
      [at, "(a) ", ""],
      [at, "", "(a) "],
    ],
    (root, i) => {
      assert.deepEqual(
        root.descendantsOfType("comment").map((node) => node.text),
        i === 0 ? ["; note"] : [],
      );
    },
  );
});

test("a tree that replaces the last of several comments becomes the child of the field before them until the comment returns", () => {
  const initial =
    "===X\nT\n===X\nx\n---X\n(r a: \ud800\n; one\n\n; two\n; three\n)";
  const at = initial.indexOf("; three");
  checkHistory(
    initial,
    [
      [at, "; three", "(b)"],
      [at, "(b)", "; three"],
    ],
    (root, i) => {
      const [field] = root.descendantsOfType("field_child");
      assert.equal(
        field.childForFieldName("child")?.text,
        i === 0 ? "(b)" : undefined,
      );
    },
  );
});

test("a comment keeps its marker when its entire body is removed and restored", () => {
  const initial = "===\nT\n===\nx\n---\n; ; note\r\n(r)";
  const at = initial.indexOf(";") + 1;
  checkHistory(
    initial,
    [
      [at, " ; note", ""],
      [at, "", " ; note"],
    ],
    (root, i) => {
      assert.deepEqual(
        root.descendantsOfType("comment")[0].children.map((node) => node.text),
        i === 0 ? [";"] : [";", " ; note"],
      );
    },
  );
});

const unsuffixedCases = [
  "===\nOne\n===\nx\n---\n(a)\n",
  "===\nTwo\n===\ny\n---\n(b)\n",
  "===\nThree\n===\nz\n---\n(c)\n",
  "===\nFour\n===\nw\n---\n(old)\n",
].join("");

test("editing the last output in a file without suffixes reuses an earlier case", () => {
  const at = unsuffixedCases.indexOf("old");
  checkHistory(
    unsuffixedCases,
    [
      [at, "old", "new"],
      [at, "new", "old"],
    ],
    (root, i, previous) => {
      const second = root.namedChild(1);
      assert.equal(second?.type, "test_case");
      assert.equal(second.id, previous.rootNode.namedChild(1).id);
      assert.equal(
        root.lastNamedChild.childForFieldName("expected")?.text,
        i === 0 ? "(new)" : "(old)",
      );
    },
  );
});

test("appending the first suffixed case turns earlier cases into a preamble until removed", () => {
  const tail = "===X\nFive\n===X\nv\n---X\n(e)\n";
  const at = unsuffixedCases.length;
  checkHistory(
    unsuffixedCases,
    [
      [at, "", tail],
      [at, tail, ""],
    ],
    (root, i) => {
      assert.deepEqual(
        root.descendantsOfType("preamble").map((node) => node.text),
        i === 0 ? [unsuffixedCases] : [],
      );
      assert.deepEqual(
        root.descendantsOfType("test_name").map((name) => name.text),
        i === 0 ? ["Five"] : ["One", "Two", "Three", "Four"],
      );
    },
  );
});

test("changing a suffix makes the formerly matching divider part of the input", () => {
  const initial = "===X\nOne\n===X\nx\n---X\n(root)";
  const at = initial.lastIndexOf("X");
  checkHistory(
    initial,
    [
      [at, "X", "Y"],
      [at, "Y", "X"],
    ],
    (root, i) => {
      const entry = root.firstNamedChild;
      assert.equal(entry?.type, "test_case");
      assert.equal(
        entry.childForFieldName("divider")?.text,
        i === 0 ? undefined : "---X",
      );
      const issue = entry.childForFieldName("issue");
      assert.equal(
        issue?.firstNamedChild?.firstNamedChild?.type,
        i === 0 ? "missing_divider" : undefined,
      );
    },
  );
});

test("editing a CST row prefix changes only that row between an entry and invalid text", () => {
  const initial = "===\nCST\n:cst\n===\nx\n---\n0:0 - 0:1 word\n1:0 - 1:1 next";
  const at = initial.indexOf("0:0");
  checkHistory(
    initial,
    [
      [at, "", "junk "],
      [at, "junk ", ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      assert.deepEqual(
        root
          .descendantsOfType("cst_entry")
          .map((row) => row.childForFieldName("node")?.text),
        i === 0 ? ["next"] : ["word", "next"],
      );
      assert.deepEqual(
        root
          .descendantsOfType("invalid_cst_text")
          .map((problem) => problem.text),
        i === 0 ? ["junk", "0:0", "-", "0:1", "word"] : [],
      );
    },
  );
});

test("appending a CST column changes the diagnosis but cannot supply the missing row number", () => {
  const initial = "===\nRows\n:cst\n===\nx\n---\n0:0 - :";
  checkHistory(
    initial,
    [
      [initial.length, "", "1"],
      [initial.length, "1", ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const missingNode = ["incomplete_syntax", "missing_cst_node"];
      assert.deepEqual(
        root
          .descendantsOfType("syntax_issue")
          .map((issue) => [
            issue.firstNamedChild?.type,
            issue.firstNamedChild?.firstNamedChild?.type,
          ]),
        i === 0
          ? [["invalid_syntax", "missing_position_row"], missingNode]
          : [
              ["invalid_syntax", "missing_end_position"],
              ["invalid_syntax", "missing_field_name"],
              missingNode,
            ],
      );
    },
  );
});

test("deleting and restoring either CST row number preserves the entry", () => {
  const initial = "===X\nRows\n:cst\n===X\nx\n---X\n  2:3 - 4:5 f: word";
  for (const digit of ["2", "4"]) {
    const at = initial.indexOf(digit);
    checkHistory(
      initial,
      [
        [at, digit, ""],
        [at, "", digit],
      ],
      (root, i) => {
        assert.equal(root.hasError, false);
        assert.deepEqual(
          root
            .descendantsOfType("missing_position_row")
            .map((node) => node.startIndex),
          i === 0 ? [at] : [],
        );
        const [row] = root.descendantsOfType("cst_entry");
        assert.equal(row.childForFieldName("field")?.text, "f");
        assert.equal(row.childForFieldName("node")?.text, "word");
      },
    );
  }
});

test("editing the recovery name or character reclassifies the quoted symbol across a comment", () => {
  const initial = "===X\nT\n===X\nx\n---X\n(UNEXPECTED\n; note\n'\\n')";
  const name = initial.indexOf("UNEXPECTED");
  const character = initial.indexOf("\\n") + 1;
  const expected = ["text_fragment", "escape", "text_fragment", "escape"];
  checkHistory(
    initial,
    [
      [name, "UNEXPECTED", "MISSING"],
      [name, "MISSING", "UNEXPECTED"],
      [character, "n", "b"],
      [character, "b", "t"],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const [symbol] = root.descendantsOfType("quoted_symbol");
      assert.equal(symbol.child(1)?.type, expected[i]);
    },
  );
});

test("switching MISSING and a CST field reports the changed leaf inside a single-quote issue", () => {
  const initial = "===X\nT\n:cst\n===X\nx\n---X\n0:0 - 0:0 MISSING: '\\n'";
  const at = initial.indexOf("MISSING");
  checkHistory(
    initial,
    [
      [at, "MISSING", "field"],
      [at, "field", "MISSING"],
    ],
    (root, i, previous) => {
      assert.equal(root.hasError, false);
      const [issue] = root.descendantsOfType("invalid_cst_text");
      const [symbol] = issue.descendantsOfType("quoted_symbol");
      const leaf = symbol.child(1);
      assert.equal(leaf?.type, i === 0 ? "escape" : "text_fragment");
      assert.equal(leaf.text, "\\n");
      assert.ok(
        previous
          .getChangedRanges(root.tree)
          .some(
            (range) =>
              range.startIndex <= leaf.startIndex &&
              range.endIndex >= leaf.endIndex,
          ),
      );
    },
  );
});

test("inserting and removing a coordinate splits and rejoins a multiline missing symbol", () => {
  const initial = '===X\nRows\n:cst\n===X\nx\n---X\n0:0 - 0:0 MISSING: "x\n"y"';
  const at = initial.indexOf('"y"');
  const coordinate = "1:0 - 1:1 ";
  checkHistory(
    initial,
    [
      [at, "", coordinate],
      [at, coordinate, ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      assert.deepEqual(
        root
          .descendantsOfType("cst_entry")
          .map((row) => row.childForFieldName("node")?.text),
        i === 0 ? ['"x', '"y"'] : ['"x\n"y"'],
      );
      assert.deepEqual(
        root
          .descendantsOfType("missing_quote_close")
          .map((node) => node.startIndex),
        i === 0 ? [at - 1] : [],
      );
    },
  );
});

test("adding a line to the header or input of a later case reuses the rows of its expected output", () => {
  const source =
    "===X\nOne\n===X\nx\n---X\n(root)\n===X\nRows\n:cst\n===X\nab\n---X\n0:0 - 0:1 a\n0:1 - 0:2 b\n";
  const parser = createParser();
  const rows = (root) =>
    root.descendantsOfType("cst_entry").map((row) => row.id);
  for (const { startIndex, insert } of [
    { startIndex: source.indexOf("Rows") + 4, insert: "\nmore" },
    { startIndex: source.indexOf("ab") + 1, insert: "\n" },
  ]) {
    const newEndIndex = startIndex + insert.length;
    const next =
      source.slice(0, startIndex) + insert + source.slice(startIndex);
    const tree = parser.parse(source);
    const parsed = rows(tree.rootNode);
    assert.equal(parsed.length, 2);
    tree.edit({
      startIndex,
      oldEndIndex: startIndex,
      newEndIndex,
      startPosition: point(source, startIndex),
      oldEndPosition: point(source, startIndex),
      newEndPosition: point(next, newEndIndex),
    });
    const edited = parser.parse(next, tree);
    assert.deepEqual(
      snapshot(edited.rootNode),
      snapshot(parser.parse(next).rootNode),
    );
    assert.deepEqual(rows(edited.rootNode), parsed);
  }
});

test("either half of a surrogate pair is undecodable until an edit adds the other half", () => {
  for (const { half, other, offset } of [
    { half: "\ud800", other: "\udc00", offset: 1 },
    { half: "\udc00", other: "\ud800", offset: 0 },
  ]) {
    const initial = `===X\nT\n===X\nx\n---X\n(a${half}b${half})`;
    const at = initial.indexOf(half) + offset;
    checkHistory(
      initial,
      [
        [at, "", other],
        [at, other, ""],
      ],
      (root, i) => {
        assert.equal(root.hasError, false);
        const parts = root.descendantsOfType([
          "text_fragment",
          "invalid_encoding",
        ]);
        assert.deepEqual(
          parts.map((part) => [part.type, part.text]),
          i === 0
            ? [
                ["text_fragment", "a\u{10000}b"],
                ["invalid_encoding", half],
              ]
            : [
                ["text_fragment", "a"],
                ["invalid_encoding", half],
                ["text_fragment", "b"],
                ["invalid_encoding", half],
              ],
        );
      },
    );
  }
});

test("deleting the last byte of a multibyte character after a token matches a fresh parse of UTF-8 input", () => {
  const sexp = "===X\nT\n===X\nx\n---X\n";
  const cst = "===X\nT\n:cst\n===X\nx\n---X\n";
  const runner = createTreeSitter();
  try {
    const parse = (...args) => {
      const result = runner.run(["parse", "--scope", "source.corpus", ...args]);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.stderr);
      return result.stdout;
    };
    for (const { name, before, character, after } of [
      {
        name: "an undecodable run before an ideographic space",
        before: Buffer.concat([Buffer.from(`${sexp}(a `), Buffer.from([255])]),
        character: "\u3000",
        after: ")",
      },
      {
        name: "a node name before an ideographic space",
        before: Buffer.from(`${sexp}(a`),
        character: "\u3000",
        after: ")",
      },
      {
        name: "a CST coordinate before an ideographic space",
        before: Buffer.from(`${cst}0:0 - 0:1`),
        character: "\u3000",
        after: "a",
      },
    ]) {
      const original = Buffer.concat([before, Buffer.from(character + after)]);
      const at = before.length + Buffer.byteLength(character) - 1;
      const originalPath = join(runner.directory, "original.txt");
      const editedPath = join(runner.directory, "edited.txt");
      writeFileSync(originalPath, original);
      writeFileSync(
        editedPath,
        Buffer.concat([original.subarray(0, at), original.subarray(at + 1)]),
      );
      assert.equal(
        parse(originalPath, "--edits", `${at} 1 `),
        parse(editedPath),
        name,
      );
    }
  } finally {
    runner.close();
  }
});
