(test_name
  !issue) @markup.heading

(test_name
  (text_fragment) @markup.heading)

[
  (header_delimiter
    !issue)
  (divider
    !issue)
  (quote)
  ":"
  "-"
] @punctuation.delimiter

[
  (header_delimiter
    (text_fragment) @punctuation.delimiter)
  (divider
    (text_fragment) @punctuation.delimiter)
]

(attribute_name) @attribute

(attribute_argument
  !issue) @string

(escape) @string.escape

[
  (attribute_argument
    (text_fragment) @string)
  (quoted_symbol
    (text_fragment) @string)
  (source_text
    (text_fragment) @string)
]

(node_type
  !issue) @type

(node_type
  (text_fragment) @type)

(field_name
  !issue) @property

(field_name
  (text_fragment) @property)

(integer
  !issue) @number

(integer
  (text_fragment) @number)

[
  "("
  ")"
] @punctuation.bracket

(comment
  [
    ";"
    (comment_text)
    (text_fragment)
  ] @comment)

[
  (error_marker)
  (missing_marker)
] @keyword
