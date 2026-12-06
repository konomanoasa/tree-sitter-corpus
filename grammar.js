const missingParts = [
  "test_name",
  "header_close",
  "attribute_parameters",
  "attribute_argument",
  "attribute_close",
  "divider",
  "expected_output",
  "node_type",
  "node_close",
  "field_child",
  "position_separator",
  "position_column",
  "range_separator",
  "end_position",
  "cst_node",
  "field_name",
];
const outcomes = ["invalid_syntax", "incomplete_syntax"];
const issueRules = {};
for (const part of missingParts) {
  for (const outcome of outcomes) {
    const symbol = `_${outcome}_missing_${part}`;
    issueRules[`${symbol}_reason`] = ($) =>
      alias($[symbol], $[`missing_${part}`]);
    issueRules[`${symbol}_outcome`] = ($) =>
      alias($[`${symbol}_reason`], $[outcome]);
  }
}
function defineIssue(part, outcome, reason, source) {
  issueRules[`_${part}_source`] = source;
  issueRules[`_${part}_reason`] = ($) => alias($[`_${part}_source`], $[reason]);
  issueRules[`_${part}_outcome`] = ($) =>
    alias($[`_${part}_reason`], $[outcome]);
}
defineIssue(
  "output_fragment",
  "invalid_syntax",
  "unexpected_output",
  ($) => $._output_fragment,
);
defineIssue(
  "extra_expected_tree",
  "invalid_syntax",
  "extra_expected_tree",
  ($) => $.s_expression,
);
defineIssue(
  "child_symbol",
  "invalid_syntax",
  "unexpected_child_symbol",
  ($) => $.node_type,
);
defineIssue("invalid_quote", "invalid_syntax", "unclosed_quoted_symbol", ($) =>
  spelling($, $._invalid_quote),
);
defineIssue(
  "incomplete_quote",
  "incomplete_syntax",
  "unclosed_quoted_symbol",
  ($) => spelling($, $._incomplete_quote),
);
defineIssue(
  "cst_text",
  "invalid_syntax",
  "invalid_cst_text",
  ($) => $._cst_text,
);
defineIssue("decode", "invalid_syntax", "invalid_encoding", ($) => $._decode);
defineIssue(
  "invalid_source_text",
  "invalid_syntax",
  "unclosed_source_text",
  ($) => spelling($, $._invalid_source_text),
);
defineIssue(
  "incomplete_source_text",
  "incomplete_syntax",
  "unclosed_source_text",
  ($) => spelling($, $._incomplete_source_text),
);
defineIssue("attr_tail", "invalid_syntax", "unexpected_attribute_text", ($) =>
  spelling($, $._attr_tail),
);
defineIssue(
  "stray_semicolon",
  "invalid_syntax",
  "unexpected_child_symbol",
  () => ";",
);
function spelling($, start) {
  return seq(start, choice($._spelling, $._damaged_span));
}

function raw($, name) {
  return choice($[name], alias($._damaged_span, $[name]));
}

function coordinates($, row) {
  return seq(
    field("row", row),
    choice(
      seq(
        alias($._colon, ":"),
        choice(field("column", $.integer), missing($, "position_column")),
      ),
      missing($, "position_separator"),
    ),
  );
}
function issue($, part) {
  return field("issue", alias($[`_${part}_outcome`], $.syntax_issue));
}
function cstNode($, quoted) {
  return choice(
    field("node", choice(alias($._cst_word, $.node_type), quoted)),
    issue($, "invalid_quote"),
    issue($, "incomplete_quote"),
    issue($, "cst_text"),
    missing($, "cst_node"),
  );
}
function sexpOutput($, required) {
  const fragment = choice(issue($, "output_fragment"), issue($, "decode"));
  const tree = seq(
    field("expected", $.s_expression),
    repeat(choice(issue($, "extra_expected_tree"), fragment)),
  );
  const withFragments = choice(tree, seq(repeat1(fragment), optional(tree)));
  return required
    ? choice(withFragments, missing($, "expected_output"))
    : optional(withFragments);
}
function missing($, part) {
  return field(
    "issue",
    choice(
      ...outcomes.map((outcome) =>
        alias($[`_${outcome}_missing_${part}_outcome`], $.syntax_issue),
      ),
    ),
  );
}

const wordSeparators = `():"'; \t\n\v\f\r\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000`;
const identifier = new RegExp(`[^${wordSeparators}]+`, "u");
const cstIdentifier = new RegExp(`[^•${wordSeparators}]+`, "u");

export default grammar({
  name: "corpus",
  extras: ($) => [$._layout, $.comment],
  externals: ($) => [
    $._start,
    $.preamble,
    $._open,
    $.test_name,
    $._close,
    $.input,
    $._divider,
    $._cst_divider,
    $._optional_divider,
    $._case_end,
    $._layout,
    $._comment_start,
    $._line_end,
    $._unfinished_header,
    $._optional_cst_divider,
    ...missingParts.flatMap((part) =>
      outcomes.map((outcome) => $[`_${outcome}_missing_${part}`]),
    ),
    $._output_fragment,
    $._invalid_quote,
    $._incomplete_quote,
    $._header_text_start,
    $._cst_row,
    $._cst_row_end,
    $._cst_text,
    $._damaged_start,
    $.text_fragment,
    $._decode,
    $._damaged_end,
    $._source_text_start,
    $._invalid_source_text,
    $._incomplete_source_text,
    $._attr_tail,
    $._colon,
    $._attribute_argument_start,
    $._spelling,
    $._quote_start,
    $._special_word,
    $._printed_quote_start,
    $._missing_marker,
    $._integer_start,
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
    test_case: ($) =>
      seq(
        field("header", $.header),
        optional(field("input", raw($, "input"))),
        choice(
          seq(
            field("divider", alias($._divider_line, $.divider)),
            sexpOutput($, true),
          ),
          seq(
            field("divider", alias($._cst_divider_line, $.divider)),
            choice(
              field("expected", $.cst_output),
              missing($, "expected_output"),
            ),
          ),
          seq(
            field("divider", alias($._optional_divider_line, $.divider)),
            sexpOutput($, false),
          ),
          seq(
            field("divider", alias($._optional_cst_divider_line, $.divider)),
            optional(field("expected", $.cst_output)),
          ),
          missing($, "divider"),
          $._unfinished_header,
        ),
        $._case_end,
      ),
    _open_line: ($) => spelling($, $._open),
    _close_line: ($) => spelling($, $._close),
    _divider_line: ($) => spelling($, $._divider),
    _cst_divider_line: ($) => spelling($, $._cst_divider),
    _optional_divider_line: ($) => spelling($, $._optional_divider),
    _optional_cst_divider_line: ($) => spelling($, $._optional_cst_divider),
    header_text: ($) => spelling($, $._header_text_start),
    comment: ($) => spelling($, $._comment_start),
    source_text: ($) => spelling($, $._source_text_start),
    attribute_argument: ($) => spelling($, $._attribute_argument_start),
    quoted_symbol: ($) => spelling($, $._quote_start),
    _printed_quote: ($) => spelling($, $._printed_quote_start),
    header: ($) =>
      seq(
        alias($._open_line, $.header_delimiter),
        choice(field("name", raw($, "test_name")), missing($, "test_name")),
        repeat(choice(field("attribute", $.attribute), $.header_text)),
        choice(
          alias($._close_line, $.header_delimiter),
          missing($, "header_close"),
        ),
      ),
    attribute: ($) =>
      seq(
        ":",
        choice(
          field(
            "name",
            alias(
              token.immediate(choice("cst", "error", "fail-fast", "skip")),
              $.attribute_name,
            ),
          ),
          seq(
            field(
              "name",
              alias(
                token.immediate(choice("language", "platform")),
                $.attribute_name,
              ),
            ),
            choice(
              seq(
                token.immediate("("),
                choice(
                  field("argument", $.attribute_argument),
                  missing($, "attribute_argument"),
                ),
                choice(token.immediate(")"), missing($, "attribute_close")),
              ),
              missing($, "attribute_parameters"),
            ),
          ),
        ),
        optional(issue($, "attr_tail")),
        $._line_end,
      ),
    s_expression: ($) =>
      seq(
        "(",
        choice(
          seq(
            choice(field("type", $.node_type), missing($, "node_type")),
            repeat($._sexp_child),
          ),
          seq(
            field("type", alias(choice("MISSING", "UNEXPECTED"), $.node_type)),
            optional(
              seq(
                choice($._printed_symbol, $.field_child, $._after_symbol),
                repeat($._sexp_child),
              ),
            ),
          ),
        ),
        choice(")", missing($, "node_close")),
      ),
    _printed_symbol: ($) =>
      choice(
        field(
          "symbol",
          choice($.node_type, alias($._printed_quote, $.quoted_symbol)),
        ),
        issue($, "invalid_quote"),
        issue($, "incomplete_quote"),
      ),
    _after_symbol: ($) =>
      choice($.s_expression, issue($, "stray_semicolon"), issue($, "decode")),
    _sexp_child: ($) =>
      choice(
        $._after_symbol,
        $.field_child,
        $.quoted_symbol,
        issue($, "child_symbol"),
        issue($, "invalid_quote"),
        issue($, "incomplete_quote"),
      ),
    node_type: ($) => choice(identifier, spelling($, $._special_word)),
    field_child: ($) =>
      seq(
        choice(
          seq(
            field("name", alias($.node_type, $.field_name)),
            alias($._colon, ":"),
          ),
          seq(missing($, "field_name"), ":"),
        ),
        choice(field("child", $.s_expression), missing($, "field_child")),
      ),
    cst_output: ($) =>
      repeat1(choice($.cst_entry, issue($, "cst_text"), issue($, "decode"))),
    cst_entry: ($) =>
      seq(
        field("start", alias($._first_position, $.position)),
        choice("-", missing($, "range_separator")),
        choice(field("end", $.position), missing($, "end_position")),
        choice($._display_text, $._cst_named_entry),
        repeat(issue($, "cst_text")),
        $._cst_row_end,
      ),
    _cst_named_entry: ($) =>
      seq(
        optional($._cst_field),
        optional(field("error", alias($._error_marker, $.error_marker))),
        choice(
          seq(
            field("missing", alias($._missing_marker, $.missing_marker)),
            alias($._colon, ":"),
            cstNode($, alias($._printed_quote, $.quoted_symbol)),
          ),
          cstNode($, $.quoted_symbol),
        ),
        optional($._display_text),
      ),
    _cst_field: ($) =>
      seq(
        choice(
          field("field", alias($._cst_word, $.field_name)),
          missing($, "field_name"),
        ),
        alias($._colon, ":"),
      ),
    _display_text: ($) =>
      choice(
        field("text", $.source_text),
        issue($, "invalid_source_text"),
        issue($, "incomplete_source_text"),
      ),
    _cst_word: ($) => choice(cstIdentifier, spelling($, $._special_word)),
    _first_position: ($) => coordinates($, alias($._first_integer, $.integer)),
    _first_integer: ($) => spelling($, $._cst_row),
    position: ($) => coordinates($, $.integer),
    integer: ($) => spelling($, $._integer_start),
    ...issueRules,
  },
});
