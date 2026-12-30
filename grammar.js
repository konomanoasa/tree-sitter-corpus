import { extraSpace } from "./unicode/characters.js";
import { characterClass } from "./unicode/ranges.js";

const outcomes = ["invalid_syntax", "incomplete_syntax"];
const missingParts = {
  header_close: ["incomplete_syntax"],
  divider: outcomes,
  expected_output: outcomes,
  node_type: outcomes,
  node_close: outcomes,
  field_child: outcomes,
  position_row: outcomes,
  position_separator: outcomes,
  position_column: outcomes,
  range_separator: outcomes,
  end_position: outcomes,
  cst_node: outcomes,
  field_name: outcomes,
  quote_close: outcomes,
};

const issueRules = {};
const issueOutcomes = {};
function defineIssue(name, reason, sources) {
  issueOutcomes[name] = Object.keys(sources);
  for (const [outcome, source] of Object.entries(sources)) {
    const rule = `_${name}_${outcome}`;
    issueRules[`${rule}_reason`] = ($) => alias($[source], $[reason]);
    issueRules[rule] = ($) => alias($[`${rule}_reason`], $[outcome]);
  }
}
for (const [part, partOutcomes] of Object.entries(missingParts)) {
  const name = `missing_${part}`;
  defineIssue(
    name,
    name,
    Object.fromEntries(
      partOutcomes.map((outcome) => [outcome, `_${outcome}_${name}`]),
    ),
  );
}
defineIssue("output_fragment", "unexpected_output", {
  invalid_syntax: "_output_fragment",
  incomplete_syntax: "_incomplete_fragment",
});
defineIssue("extra_tree", "extra_expected_tree", {
  invalid_syntax: "_extra_tree",
  incomplete_syntax: "_incomplete_extra_tree",
});
defineIssue("child_symbol", "unexpected_child_symbol", {
  invalid_syntax: "_child_symbol",
  incomplete_syntax: "_incomplete_child_symbol",
});
defineIssue("cst_text", "invalid_cst_text", {
  invalid_syntax: "_cst_text",
  incomplete_syntax: "_incomplete_fragment",
});
defineIssue("cst_quote", "invalid_cst_text", {
  invalid_syntax: "_single_quote",
  incomplete_syntax: "_incomplete_cst_quote",
});
defineIssue("missing_cst_quote", "invalid_cst_text", {
  invalid_syntax: "_missing_single_quote",
  incomplete_syntax: "_incomplete_missing_cst_quote",
});
defineIssue("decode", "invalid_encoding", { invalid_syntax: "_decode" });
defineIssue("attribute_text", "unexpected_attribute_text", {
  invalid_syntax: "attribute_text",
  incomplete_syntax: "incomplete_attribute_text",
});

function issue($, name) {
  return field(
    "issue",
    choice(
      ...issueOutcomes[name].map((outcome) =>
        alias($[`_${name}_${outcome}`], $.syntax_issue),
      ),
    ),
  );
}

function quoted($, start, ...escapes) {
  return seq(
    start,
    $.quote,
    repeat(choice($.text_fragment, ...escapes, issue($, "decode"))),
    choice($.quote, issue($, "missing_quote_close")),
  );
}

function printedType($, name) {
  return prec.right(
    seq(field("type", alias(name, $.node_type)), optional($._stray_bytes)),
  );
}

function spelling($, start, text = $._spelling) {
  return seq(start, choice(text, $._damaged_span));
}

function raw($, name) {
  return choice($[name], alias($.damaged_text, $[name]));
}

function word($, name) {
  return choice(alias($._word, $[name]), alias($.damaged_word, $[name]));
}

function integer($) {
  return choice($.integer, alias($.damaged_integer, $.integer));
}

function attributeName($, ...names) {
  return field(
    "name",
    alias(token.immediate(choice(...names)), $.attribute_name),
  );
}

export default grammar({
  name: "corpus",
  extras: ($) => [
    new RegExp(characterClass(extraSpace), "u"),
    $._layout,
    $.comment,
  ],
  inline: ($) => [$._sexp_child, $._row_colon],
  externals: ($) => [
    $._start,
    $.preamble,
    $._open,
    $._test_name_start,
    $._close,
    $.input,
    $._divider,
    $._cst_divider,
    $._case_end,
    $._layout,
    $._comment_start,
    $._empty_comment,
    $._line_end,
    ...Object.entries(missingParts).flatMap(([part, partOutcomes]) =>
      partOutcomes.map((outcome) => $[`_${outcome}_missing_${part}`]),
    ),
    $._output_fragment,
    $._incomplete_fragment,
    $._header_text_start,
    $._cst_text,
    $._damaged_start,
    $.text_fragment,
    $._decode,
    $._damaged_end,
    $._source_text_start,
    $._attribute_tail,
    $._incomplete_attribute_tail,
    $._colon,
    $._hyphen,
    $._semicolon,
    $._attribute_argument_start,
    $._spelling,
    $.quote,
    $.escape,
    $._double_quote_start,
    $._single_quote_start,
    $._word,
    $._missing_name,
    $._unexpected_name,
    $._damaged_word,
    $._damaged_colon,
    $._pending_tree_start,
    $._pending_child_end,
    $._printed_quote_start,
    $._control_quote_start,
    $._missing_marker,
    $.integer,
    $._damaged_integer,
    $._error_marker,
    $._error_sentinel,
  ],
  rules: {
    corpus: ($) =>
      seq($._start, optional(raw($, "preamble")), repeat($.test_case)),
    _damaged_span: ($) =>
      seq(
        $._damaged_start,
        repeat1(choice($.text_fragment, issue($, "decode"))),
        $._damaged_end,
      ),
    damaged_text: ($) => $._damaged_span,
    test_case: ($) => {
      const stray = choice(issue($, "output_fragment"), $._stray_bytes);
      return seq(
        field("header", $.header),
        optional(field("input", raw($, "input"))),
        optional(
          choice(
            seq(
              field("divider", alias($.divider_line, $.divider)),
              choice(
                seq(
                  repeat(stray),
                  optional(
                    seq(
                      field("expected", $.s_expression),
                      repeat(choice(issue($, "extra_tree"), stray)),
                    ),
                  ),
                ),
                issue($, "missing_expected_output"),
              ),
            ),
            seq(
              field("divider", alias($.cst_divider_line, $.divider)),
              optional(
                choice(
                  field("expected", $.cst_output),
                  issue($, "missing_expected_output"),
                ),
              ),
            ),
            issue($, "missing_divider"),
          ),
        ),
        $._case_end,
      );
    },
    open_line: ($) => spelling($, $._open),
    close_line: ($) => spelling($, $._close),
    divider_line: ($) => spelling($, $._divider),
    cst_divider_line: ($) => spelling($, $._cst_divider),
    test_name: ($) => spelling($, $._test_name_start),
    header_text: ($) => spelling($, $._header_text_start),
    comment: ($) =>
      seq(
        alias($._comment_start, ";"),
        choice(
          alias($._spelling, $.comment_text),
          $._damaged_span,
          $._empty_comment,
        ),
      ),
    source_text: ($) => quoted($, $._source_text_start, $.escape),
    attribute_argument: ($) => spelling($, $._attribute_argument_start),
    attribute_text: ($) => spelling($, $._attribute_tail),
    incomplete_attribute_text: ($) => spelling($, $._incomplete_attribute_tail),
    quoted_symbol: ($) => quoted($, $._double_quote_start, $.escape),
    single_quoted_symbol: ($) => quoted($, $._single_quote_start, $.escape),
    _single_quote: ($) => alias($.single_quoted_symbol, $.quoted_symbol),
    _incomplete_cst_quote: ($) => seq($._single_quote, $._pending_child_end),
    missing_single_quoted_symbol: ($) => quoted($, $._single_quote_start),
    _missing_single_quote: ($) =>
      alias($.missing_single_quoted_symbol, $.quoted_symbol),
    _incomplete_missing_cst_quote: ($) =>
      seq($._missing_single_quote, $._pending_child_end),
    printed_symbol: ($) => quoted($, $._printed_quote_start),
    _control_symbol: ($) =>
      seq($._control_quote_start, $.quote, $.escape, $.quote),
    header: ($) =>
      seq(
        alias($.open_line, $.header_delimiter),
        repeat(
          choice(
            field("name", $.test_name),
            seq(field("attribute", $.attribute), $._line_end),
            $.header_text,
          ),
        ),
        choice(
          alias($.close_line, $.header_delimiter),
          issue($, "missing_header_close"),
        ),
      ),
    attribute: ($) =>
      seq(
        ":",
        choice(
          seq(
            attributeName($, "cst", "error", "fail-fast", "skip"),
            optional(
              spelling(
                $,
                $._attribute_tail,
                alias($._spelling, $.text_fragment),
              ),
            ),
          ),
          seq(
            attributeName($, "language", "platform"),
            optional(
              seq(
                token.immediate("("),
                optional(field("argument", $.attribute_argument)),
                optional(
                  seq(
                    token.immediate(")"),
                    optional($._stray_bytes),
                    optional(issue($, "attribute_text")),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    s_expression: ($) =>
      seq(
        "(",
        choice(
          field("type", word($, "node_type")),
          issue($, "missing_node_type"),
          seq($._missing_type, optional($._symbol_child)),
          seq($._unexpected_type, optional($._unexpected_child)),
        ),
        repeat($._sexp_child),
        choice(")", issue($, "missing_node_close")),
      ),
    _missing_type: ($) => printedType($, $._missing_name),
    _unexpected_type: ($) => printedType($, $._unexpected_name),
    _symbol_child: ($) =>
      prec(
        1,
        field(
          "symbol",
          choice(
            word($, "node_type"),
            alias($.printed_symbol, $.quoted_symbol),
          ),
        ),
      ),
    _unexpected_child: ($) =>
      choice(
        $._symbol_child,
        field(
          "symbol",
          choice(integer($), alias($._control_symbol, $.quoted_symbol)),
        ),
      ),
    _sexp_child: ($) =>
      choice(
        $.s_expression,
        $.field_child,
        issue($, "child_symbol"),
        $._stray_bytes,
      ),
    _extra_tree: ($) => $.s_expression,
    _incomplete_extra_tree: ($) => seq($._pending_tree_start, $.s_expression),
    _child_symbol: ($) =>
      choice(
        word($, "node_type"),
        $.quoted_symbol,
        $._single_quote,
        alias($._semicolon, ";"),
      ),
    _incomplete_child_symbol: ($) => seq($._child_symbol, $._pending_child_end),
    damaged_word: ($) => spelling($, $._damaged_word),
    field_child: ($) =>
      prec.right(
        seq(
          choice(
            field("name", word($, "field_name")),
            issue($, "missing_field_name"),
          ),
          alias($._colon, ":"),
          choice(
            seq(optional($._stray_bytes), field("child", $.s_expression)),
            $._stray_bytes,
            issue($, "missing_field_child"),
          ),
        ),
      ),
    cst_output: ($) =>
      repeat1(choice($.cst_entry, issue($, "cst_text"), $._stray_bytes)),
    cst_entry: ($) =>
      seq(
        field("start", $.position),
        $._range,
        choice(
          field("text", $.source_text),
          seq(
            $._cst_named_entry,
            optional(
              seq(optional($._stray_bytes), field("text", $.source_text)),
            ),
          ),
        ),
        repeat(choice(issue($, "cst_text"), $._stray_bytes)),
        $._line_end,
      ),
    _range: ($) =>
      choice(
        seq(
          choice(
            seq(optional($._stray_bytes), alias($._hyphen, "-")),
            issue($, "missing_range_separator"),
          ),
          choice(
            field("end", $.position),
            $._damaged_range_end,
            issue($, "missing_end_position"),
          ),
        ),
        $._damaged_range_end,
      ),
    _damaged_range_end: ($) =>
      seq($._stray_bytes, optional(field("end", $.position))),
    _cst_named_entry: ($) =>
      seq(
        optional($._cst_field),
        optional(
          seq(
            optional($._stray_bytes),
            field("error", alias($._error_marker, $.error_marker)),
          ),
        ),
        $._cst_node,
      ),
    _cst_field: ($) =>
      seq(
        choice(
          seq(optional($._stray_bytes), field("field", word($, "field_name"))),
          issue($, "missing_field_name"),
        ),
        $._row_colon,
      ),
    _cst_node: ($) =>
      choice(
        seq(
          optional($._stray_bytes),
          choice(
            seq(
              field("missing", alias($._missing_marker, $.missing_marker)),
              $._row_colon,
              optional($._stray_bytes),
              choice(
                field("node", alias($.printed_symbol, $.quoted_symbol)),
                issue($, "missing_cst_quote"),
                issue($, "missing_cst_node"),
              ),
            ),
            field("node", choice(word($, "node_type"), $.quoted_symbol)),
            issue($, "cst_quote"),
          ),
        ),
        issue($, "missing_cst_node"),
        issue($, "cst_text"),
      ),
    _stray_bytes: ($) =>
      prec.right(
        repeat1(seq($._damaged_start, issue($, "decode"), $._damaged_end)),
      ),
    _row_colon: ($) =>
      seq(
        repeat(seq($._damaged_colon, issue($, "decode"), $._damaged_end)),
        alias($._colon, ":"),
      ),
    position: ($) =>
      choice(
        seq(
          choice(field("row", integer($)), issue($, "missing_position_row")),
          $._row_colon,
          choice(
            seq(optional($._stray_bytes), field("column", integer($))),
            issue($, "missing_position_column"),
          ),
        ),
        seq(field("row", integer($)), issue($, "missing_position_separator")),
      ),
    damaged_integer: ($) => spelling($, $._damaged_integer),
    ...issueRules,
  },
});
