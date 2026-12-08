import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import Corpus from "@konomanoasa/tree-sitter-corpus";
import Parser from "tree-sitter";
import { createTreeSitter } from "../scripts/tree-sitter.js";

function point(source, index) {
  const prefix = source.slice(0, index);
  return {
    row: prefix.split("\n").length - 1,
    column: index - prefix.lastIndexOf("\n") - 1,
  };
}

function snapshot(node) {
  return [
    node.type,
    node.startIndex,
    node.endIndex,
    node.isMissing,
    node.children.map((child, i) => [
      node.fieldNameForChild(i),
      snapshot(child),
    ]),
  ];
}

function checkHistory(initial, changes, verify) {
  const parser = new Parser();
  parser.setLanguage(Corpus);
  let source = initial;
  let tree = parser.parse(source);
  for (const [i, [at, removed, inserted]] of changes.entries()) {
    assert.equal(source.slice(at, at + removed.length), removed);
    const next =
      source.slice(0, at) + inserted + source.slice(at + removed.length);
    tree.edit({
      startIndex: at,
      oldEndIndex: at + removed.length,
      newEndIndex: at + inserted.length,
      startPosition: point(source, at),
      oldEndPosition: point(source, at + removed.length),
      newEndPosition: point(next, at + inserted.length),
    });
    tree = parser.parse(next, tree);
    const fresh = parser.parse(next);
    assert.deepEqual(
      snapshot(tree.rootNode),
      snapshot(fresh.rootNode),
      `edit ${i + 1}: ${JSON.stringify(next)}`,
    );
    verify(tree.rootNode, i);
    source = next;
  }
}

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
  const initial = "===X\nA\n:language(corpus\n B  \n C \n===X\nx\n---X\n(r)";
  const at = initial.indexOf("\n B");
  checkHistory(
    initial,
    [
      [at, "", ")"],
      [at, ")", ""],
    ],
    (root, i) => {
      assert.equal(root.hasError, false);
      const [header] = root.descendantsOfType("header");
      assert.deepEqual(
        header.childrenForFieldName("name").map((part) => part.text),
        i === 0 ? ["A"] : ["A", "B  \n C"],
      );
      assert.deepEqual(
        header.descendantsOfType("header_text").map((part) => part.text),
        i === 0 ? ["B  ", "C "] : [],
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
