#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <stdint.h>
#include <string.h>

enum {
  CST = 1,
  OPTIONAL_OUTPUT = 2,
  DAMAGED = 4,
  /* The line starts with a comment or, in CST output, a coordinate. */
  LINE_HEAD = 8
};
#define NONE UINT32_MAX

typedef struct {
  uint32_t flags, row, close_row, divider_row, next_row;
  uint32_t last_name_row, input_length, raw_left;
} State;

typedef struct {
  int32_t *data;
  size_t capacity;
  uint32_t length, ending, marker_length;
  bool failed;
} Line;

typedef struct {
  uint32_t length, divider_row, divider_width, input_length;
} Body;

typedef struct {
  uint32_t start;
  bool name_ended;
} HeaderCandidate;

typedef struct {
  uint32_t start, end, flags;
  bool attribute, ends_name;
} HeaderLine;

typedef struct {
  const int32_t *data;
  uint32_t length;
} Suffix;

/* Lengths up to the end of a line, its last closing character, and its last
   character other than a carriage return or white space. */
typedef struct {
  uint32_t length, closed_length, marker_length, text_length;
} LineTail;

static void advance(TSLexer *lexer) {
  lexer->advance(lexer, false);
}

static bool emit(TSLexer *lexer, enum TokenType token) {
  lexer->result_symbol = token;
  return true;
}

static bool finish(TSLexer *lexer, enum TokenType token) {
  lexer->mark_end(lexer);
  return emit(lexer, token);
}

static bool punctuation(TSLexer *lexer, enum TokenType token) {
  advance(lexer);
  return finish(lexer, token);
}

static bool end_of_line(TSLexer *lexer) {
  return lexer->eof(lexer) || lexer->lookahead == '\n';
}

static bool inline_space(int32_t c) {
  return c == ' ' ||
    c == '\t' ||
    c == '\v' ||
    c == '\f' ||
    c == '\r' ||
    c == 0x85 ||
    c == 0xa0 ||
    c == 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) ||
    c == 0x2028 ||
    c == 0x2029 ||
    c == 0x202f ||
    c == 0x205f ||
    c == 0x3000;
}

static bool ascii_digit(int32_t c) {
  return c >= '0' && c <= '9';
}

static bool quotation_mark(int32_t c) {
  return c == '"' || c == '\'';
}

static bool word_character(int32_t c, bool cst) {
  return !inline_space(c) &&
    c != '\n' &&
    c != ':' &&
    c != '(' &&
    c != ')' &&
    !quotation_mark(c) &&
    c != ';' &&
    !(cst && (c == 0x2022 || c == '`'));
}

static bool word_start(TSLexer *lexer, bool cst) {
  return !lexer->eof(lexer) && word_character(lexer->lookahead, cst);
}

static bool append(Line *line, int32_t c) {
  if (line->length == line->capacity) {
    if (line->capacity >= SIZE_MAX / sizeof(*line->data) / 2) return false;
    size_t capacity = line->capacity ? 2 * line->capacity : 64;
    int32_t *data = ts_realloc(line->data, capacity * sizeof(*data));
    if (!data) return false;
    line->data = data;
    line->capacity = capacity;
  }
  line->data[line->length++] = c;
  return true;
}

static bool read_line(TSLexer *lexer, Line *line) {
  if (line->failed || lexer->eof(lexer)) return false;
  line->length = 0;
  line->ending = 0;
  while (!end_of_line(lexer)) {
    if (!append(line, lexer->lookahead)) {
      line->failed = true;
      return false;
    }
    advance(lexer);
  }
  bool crlf = lexer->lookahead == '\n' &&
    line->length &&
    line->data[line->length - 1] == '\r';
  if (crlf) --line->length;
  line->marker_length = line->length;
  while (line->marker_length && line->data[line->marker_length - 1] == '\r')
    --line->marker_length;
  if (lexer->lookahead == '\n') {
    line->ending = crlf ? 2 : 1;
    advance(lexer);
  }
  return true;
}

static uint32_t run_width(const Line *line, int32_t c) {
  uint32_t i = 0;
  while (i < line->length && line->data[i] == c) ++i;
  return i;
}

static Suffix marker_suffix(const Line *line, uint32_t width) {
  return (Suffix){line->data + width, line->marker_length - width};
}

static bool matches_suffix(const Line *line, uint32_t width, Suffix suffix) {
  return width >= 3 &&
    line->marker_length - width == suffix.length &&
    (!suffix.length ||
      !memcmp(
        line->data + width,
        suffix.data,
        suffix.length * sizeof(*suffix.data)
      ));
}

static bool spells(const int32_t *text, uint32_t length, const char *word) {
  if (length != strlen(word)) return false;
  for (uint32_t i = 0; i < length; ++i)
    if (text[i] != word[i]) return false;
  return true;
}

static HeaderLine header_line(const Line *line) {
  static const struct {
    const char *name;
    uint32_t flags;
    bool parameterized;
  } attributes[] = {
    {"cst", CST, false},
    {"error", OPTIONAL_OUTPUT, false},
    {"fail-fast", 0, false},
    {"language", 0, true},
    {"platform", 0, true},
    {"skip", OPTIONAL_OUTPUT, false}
  };
  HeaderLine text = {.end = line->length};
  while (text.start < text.end && inline_space(line->data[text.start]))
    ++text.start;
  while (text.end > text.start && inline_space(line->data[text.end - 1]))
    --text.end;
  if (text.start == text.end || line->data[text.start] != ':') return text;
  uint32_t name = text.start + 1, name_end = name;
  while (name_end < text.end && line->data[name_end] != '(') ++name_end;
  for (size_t i = 0; i < sizeof(attributes) / sizeof(*attributes); ++i) {
    if (!spells(line->data + name, name_end - name, attributes[i].name))
      continue;
    text.attribute = true;
    text.flags = attributes[i].flags;
    text.ends_name =
      !attributes[i].parameterized || line->data[text.end - 1] == ')';
    break;
  }
  return text;
}

static bool closes_header(
  HeaderCandidate *header,
  const Line *line,
  bool delimiter,
  uint32_t position
) {
  if (delimiter) {
    if (header->start != NONE) return true;
    *header = (HeaderCandidate){.start = position};
  } else if (header->start != NONE && !header->name_ended) {
    HeaderLine text = header_line(line);
    if (text.start == text.end) header->start = NONE;
    header->name_ended = text.ends_name;
  }
  return false;
}

static bool start_document(State *state, TSLexer *lexer) {
  Line line = {0}, selected = {0};
  Suffix suffix = {0};
  HeaderCandidate header = {.start = NONE};
  uint32_t offset = 0, first = NONE;
  bool complete = false;
  while (!(complete && suffix.length) && read_line(lexer, &line)) {
    uint32_t width = run_width(&line, '=');
    uint32_t length = line.length + line.ending;
    if (!suffix.length && width >= 3 && width < line.marker_length) {
      selected = line;
      line = (Line){0};
      suffix = marker_suffix(&selected, width);
      header = (HeaderCandidate){.start = offset};
      first = offset;
      complete = false;
    } else if (!complete) {
      bool delimiter = matches_suffix(&line, width, suffix);
      if (delimiter && first == NONE) first = offset;
      complete = closes_header(&header, &line, delimiter, offset);
    }
    offset += length;
  }
  /* An unfinished first header can still be completed at EOF. */
  bool found = complete || (first != NONE && header.start == first);
  state->raw_left = found ? header.start : offset;
  ts_free(selected.data);
  ts_free(line.data);
  return !line.failed && emit(lexer, START);
}

static void
plan_header(State *state, TSLexer *lexer, Suffix suffix, Line *line) {
  bool name_ended = false;
  for (uint32_t row = 1; read_line(lexer, line); ++row) {
    if (matches_suffix(line, run_width(line, '='), suffix)) {
      state->close_row = row;
      return;
    }
    HeaderLine text = header_line(line);
    state->flags |= text.flags;
    name_ended |= text.ends_name;
    if (!name_ended && !text.attribute) state->last_name_row = row;
  }
}

static void plan_body(State *state, TSLexer *lexer, Suffix suffix, Line *line) {
  Body body = {.divider_row = NONE}, before_header = body;
  HeaderCandidate next = {.start = NONE};
  uint32_t previous_ending = 0;
  for (uint32_t row = state->close_row + 1; read_line(lexer, line); ++row) {
    bool delimiter = matches_suffix(line, run_width(line, '='), suffix);
    if (delimiter && next.start == NONE) before_header = body;
    if (closes_header(&next, line, delimiter, row)) {
      state->next_row = next.start;
      body = before_header;
      break;
    }
    uint32_t width = run_width(line, '-');
    if (width >= body.divider_width && matches_suffix(line, width, suffix)) {
      body.divider_row = row;
      body.divider_width = width;
      body.input_length = body.length - previous_ending;
    }
    body.length += line->length + line->ending;
    previous_ending = line->ending;
  }
  state->divider_row = body.divider_row;
  state->input_length =
    body.divider_row == NONE ? body.length : body.input_length;
}

static bool open_case(State *state, TSLexer *lexer) {
  Line open = {0}, line = {0};
  bool ok = read_line(lexer, &open);
  if (ok) {
    Suffix suffix = marker_suffix(&open, run_width(&open, '='));
    *state = (State){
      .raw_left = open.marker_length,
      .close_row = NONE,
      .next_row = NONE
    };
    plan_header(state, lexer, suffix, &line);
    plan_body(state, lexer, suffix, &line);
    ok = !line.failed;
  }
  ts_free(open.data);
  ts_free(line.data);
  return ok && emit(lexer, OPEN);
}

/* Starts a lexeme whose `length` characters the following tokens read. */
static bool
start(State *state, TSLexer *lexer, enum TokenType token, uint32_t length) {
  state->raw_left = length;
  return emit(lexer, token);
}

/* Splits a lexeme to preserve the byte ranges of its undecodable parts. */
static bool damaged_start(State *state, TSLexer *lexer, uint32_t length) {
  state->flags |= DAMAGED;
  return start(state, lexer, DAMAGED_START, length);
}

static bool
span(State *state, TSLexer *lexer, uint32_t *length, enum TokenType token) {
  uint32_t left = *length, rows = 0;
  *length = 0;
  for (uint32_t i = 0; i < left; ++i) {
    if (lexer->eof(lexer)) return false;
    if (lexer->lookahead == -1) return damaged_start(state, lexer, left);
    if (lexer->lookahead == '\n') ++rows;
    advance(lexer);
  }
  state->row += rows;
  return finish(lexer, token);
}

static bool damaged_span(State *state, TSLexer *lexer) {
  if (!state->raw_left) {
    state->flags &= ~(uint32_t)DAMAGED;
    return emit(lexer, DAMAGED_END);
  }
  if (lexer->eof(lexer)) return false;
  bool bad = lexer->lookahead == -1;
  do {
    if (lexer->lookahead == '\n') ++state->row;
    advance(lexer);
    --state->raw_left;
  } while (
    state->raw_left && !lexer->eof(lexer) && (lexer->lookahead == -1) == bad
  );
  return finish(lexer, bad ? DECODE : TEXT_FRAGMENT);
}

static LineTail line_tail(TSLexer *lexer, int32_t closing) {
  LineTail tail = {0};
  int32_t last = 0;
  while (!end_of_line(lexer)) {
    last = lexer->lookahead;
    advance(lexer);
    ++tail.length;
    if (last == closing) tail.closed_length = tail.length;
    if (last != '\r') tail.marker_length = tail.length;
    if (!inline_space(last)) tail.text_length = tail.length;
  }
  if (lexer->lookahead == '\n' && last == '\r') --tail.length;
  return tail;
}

/* Finds the character that decides what the line starts with. */
static int32_t line_start(TSLexer *lexer) {
  while (inline_space(lexer->lookahead) || lexer->lookahead == -1)
    advance(lexer);
  return lexer->lookahead;
}

/* An edit that affects the line break after a comment must affect the comment:
   inside it, the parser cannot undo the reductions made before it. */
static bool comment(State *state, TSLexer *lexer) {
  uint32_t length = line_tail(lexer, 0).length;
  if (lexer->lookahead == '\n') advance(lexer);
  line_start(lexer);
  return start(state, lexer, COMMENT, length);
}

static bool header_text(State *state, TSLexer *lexer) {
  Line line = {0};
  bool name = state->row <= state->last_name_row;
  uint32_t length = 0, offset = 0;
  for (uint32_t row = state->row; read_line(lexer, &line); ++row) {
    HeaderLine text = header_line(&line);
    if (text.attribute) break;
    length = offset + (name ? text.end : line.length);
    if (row >= state->last_name_row) break;
    offset += line.length + line.ending;
  }
  ts_free(line.data);
  return !line.failed &&
    length &&
    start(state, lexer, name ? TEST_NAME_START : HEADER_TEXT, length);
}

static bool attribute_argument(State *state, TSLexer *lexer) {
  LineTail tail = line_tail(lexer, ')');
  uint32_t length = tail.closed_length ? tail.closed_length - 1 : tail.length;
  if (length) return start(state, lexer, ATTRIBUTE_ARGUMENT, length);
  return !tail.length && emit(lexer, LINE_END);
}

static bool attribute_tail(State *state, TSLexer *lexer, const bool *valid) {
  uint32_t length = 0;
  for (; lexer->lookahead == -1; ++length) advance(lexer);
  bool isolated = end_of_line(lexer) || inline_space(lexer->lookahead);
  if (length && isolated && valid[DAMAGED_START])
    return damaged_start(state, lexer, length);
  length += line_tail(lexer, 0).text_length;
  return start(state, lexer, ATTRIBUTE_TAIL, length);
}

/* A backslash escapes the next character. */
static bool escaped_text(
  State *state,
  TSLexer *lexer,
  enum TokenType token,
  enum TokenType bad
) {
  int32_t quote = lexer->lookahead;
  uint32_t length = 1;
  bool escaped = false, closed = false;
  advance(lexer);
  while (!closed && !end_of_line(lexer)) {
    int32_t c = lexer->lookahead;
    advance(lexer);
    if (c == '\r' && lexer->lookahead == '\n') break;
    ++length;
    closed = c == quote && !escaped;
    escaped = c == '\\' && !escaped;
  }
  return start(state, lexer, closed ? token : bad + lexer->eof(lexer), length);
}

/* Printed symbols have no escapes; the text after a quote tells if it closes. */
static bool printed_symbol(State *state, TSLexer *lexer) {
  int32_t quote = lexer->lookahead;
  uint32_t length = 1, candidate = 0;
  enum { OUTSIDE, OPENED, NAMED, SEPARATED } node = OUTSIDE;
  advance(lexer);
  while (!end_of_line(lexer)) {
    int32_t c = lexer->lookahead;
    /* A quote separated from a later node's name opens that node's symbol. */
    if (candidate && node == SEPARATED && quotation_mark(c)) break;
    if (c == '(') node = OPENED;
    else if (node && word_character(c, false)) node = NAMED;
    else node = node >= NAMED && inline_space(c) ? SEPARATED : OUTSIDE;
    advance(lexer);
    if (c == '\r' && lexer->lookahead == '\n') break;
    ++length;
    if (c != quote) continue;
    uint32_t end = length;
    while (inline_space(lexer->lookahead)) {
      advance(lexer);
      ++length;
    }
    bool closed = end_of_line(lexer);
    while (lexer->lookahead == '(' || lexer->lookahead == ')') {
      closed = true;
      advance(lexer);
      ++length;
    }
    /* Parentheses touching another quote belong to the symbol. */
    if (closed && lexer->lookahead != quote)
      return start(state, lexer, PRINTED_QUOTE_START, end);
    if (!candidate && end < length) candidate = end;
  }
  if (candidate) return start(state, lexer, PRINTED_QUOTE_START, candidate);
  return start(state, lexer, INVALID_QUOTE + lexer->eof(lexer), length);
}

/* CST output prints a missing symbol without escapes at the end of the row. */
static bool missing_symbol(State *state, TSLexer *lexer) {
  LineTail tail = line_tail(lexer, lexer->lookahead);
  if (tail.closed_length > 1)
    return start(state, lexer, PRINTED_QUOTE_START, tail.closed_length);
  return start(state, lexer, INVALID_QUOTE + lexer->eof(lexer), tail.length);
}

/* The mark of a missing symbol ends the row or precedes the symbol. */
static bool missing_marker(TSLexer *lexer) {
  bool damaged = false;
  do {
    damaged |= lexer->lookahead == -1;
    advance(lexer);
  } while (inline_space(lexer->lookahead) || lexer->lookahead == -1);
  return quotation_mark(lexer->lookahead) || (end_of_line(lexer) && !damaged);
}

/* `length` counts the undecodable bytes already read. */
static bool output_word(
  State *state,
  TSLexer *lexer,
  bool cst,
  const bool *valid,
  uint32_t length
) {
  int32_t word[sizeof("UNEXPECTED") - 1];
  bool damaged = length;
  for (; word_start(lexer, cst); ++length) {
    damaged |= lexer->lookahead == -1;
    if (length < sizeof(word) / sizeof(*word)) word[length] = lexer->lookahead;
    advance(lexer);
  }
  if (damaged) return start(state, lexer, DAMAGED_WORD, length);
  lexer->mark_end(lexer);
  bool missing = spells(word, length, "MISSING");
  if (valid[PRINTED_NAME] && (missing || spells(word, length, "UNEXPECTED")))
    return emit(lexer, PRINTED_NAME);
  bool marker = valid[MISSING_MARKER] && missing && lexer->lookahead == ':';
  return emit(lexer, marker && missing_marker(lexer) ? MISSING_MARKER : WORD);
}

static bool coordinate(State *state, TSLexer *lexer, uint32_t length) {
  while (ascii_digit(lexer->lookahead) || lexer->lookahead == -1) {
    ++length;
    advance(lexer);
  }
  return start(state, lexer, INTEGER_START, length);
}

static bool fragment(TSLexer *lexer, bool cst) {
  bool close = !cst && lexer->lookahead == ')';
  do {
    advance(lexer);
  } while (
    !close &&
    !end_of_line(lexer) &&
    !inline_space(lexer->lookahead) &&
    lexer->lookahead != -1 &&
    (cst || (lexer->lookahead != '(' && lexer->lookahead != ')'))
  );
  return finish(lexer, cst ? CST_TEXT : OUTPUT_FRAGMENT);
}

/* Reports the part required before the current character. */
static bool missing_part(
  const State *state,
  TSLexer *lexer,
  const bool *valid,
  bool boundary
) {
  int32_t c = lexer->lookahead;
  bool eof = lexer->eof(lexer), line_end = eof || c == '\n';
  const struct {
    enum TokenType invalid;
    bool missing;
  } parts[] = {
    {INVALID_DIVIDER, boundary && state->close_row != NONE},
    {INVALID_EXPECTED_OUTPUT, boundary && !(state->flags & OPTIONAL_OUTPUT)},
    {INVALID_NODE_TYPE, boundary || (!line_end && !word_character(c, false))},
    {INVALID_NODE_CLOSE, boundary},
    {INVALID_FIELD_CHILD, boundary || (!line_end && c != '(')},
    {INVALID_POSITION_SEPARATOR, c != ':'},
    {INVALID_POSITION_COLUMN, !ascii_digit(c)},
    {INVALID_RANGE_SEPARATOR, c != '-'},
    {INVALID_END_POSITION, !ascii_digit(c)},
    {INVALID_CST_NODE, line_end}
  };
  for (size_t i = 0; i < sizeof(parts) / sizeof(*parts); ++i) {
    enum TokenType token = parts[i].invalid + eof;
    if (parts[i].missing && valid[token]) return emit(lexer, token);
  }
  return false;
}

/* Undecodable bytes belong to the number or the name that they touch. */
static bool undecodable(
  State *state,
  TSLexer *lexer,
  bool cst,
  bool number,
  const bool *valid
) {
  bool missing = missing_part(state, lexer, valid, false);
  uint32_t length = 0;
  for (; lexer->lookahead == -1; ++length) advance(lexer);
  int32_t c = lexer->lookahead;
  if (number && (c == ':' || ascii_digit(c) || valid[INVALID_POSITION_COLUMN]))
    return coordinate(state, lexer, length);
  bool separator = c == '-' && valid[HYPHEN];
  if (!separator && (c == ':' || word_start(lexer, cst))) {
    if (valid[DAMAGED_WORD])
      return output_word(state, lexer, cst, valid, length);
    if (missing) return true;
  }
  /* Between lexemes, they are a name only if no later lexeme can be it. */
  while (inline_space(lexer->lookahead)) advance(lexer);
  c = lexer->lookahead;
  bool later = word_start(lexer, cst) ||
    quotation_mark(c) ||
    (c == 0x2022 && valid[ERROR_MARKER]);
  bool name = c == ':' || (cst && !later) || !valid[DAMAGED_START];
  if (name && valid[DAMAGED_WORD])
    return start(state, lexer, DAMAGED_WORD, length);
  return valid[DAMAGED_START] ? damaged_start(state, lexer, length) : missing;
}

static bool case_token(State *state, TSLexer *lexer, const bool *valid) {
  if (valid[CLOSE] && state->row == state->close_row)
    return start(state, lexer, CLOSE, line_tail(lexer, 0).marker_length);
  enum TokenType divider = (state->flags & CST) ? CST_DIVIDER : DIVIDER;
  if (valid[divider])
    return start(state, lexer, divider, line_tail(lexer, 0).marker_length);
  if (valid[TEST_NAME_START] || valid[HEADER_TEXT])
    return header_text(state, lexer);
  return valid[ATTRIBUTE_TAIL] && attribute_tail(state, lexer, valid);
}

static bool output_token(State *state, TSLexer *lexer, const bool *valid) {
  int32_t c = lexer->lookahead;
  bool cst = (state->flags & CST) != 0;
  bool line_head = (state->flags & LINE_HEAD) != 0;
  if (c == ';' && line_head) return comment(state, lexer);
  if (c == ':' && valid[COLON]) return punctuation(lexer, COLON);
  if (c == '-' && valid[HYPHEN]) return punctuation(lexer, HYPHEN);
  if (c == 0x2022 && valid[ERROR_MARKER])
    return punctuation(lexer, ERROR_MARKER);
  if (c == ':' && valid[INVALID_FIELD_NAME])
    return emit(lexer, INVALID_FIELD_NAME);
  /* Outside a row, a coordinate has to start the line. */
  bool number = valid[INTEGER_START] && (line_head || !valid[CASE_END]);
  if (c == -1) return undecodable(state, lexer, cst, number, valid);
  if (number && ascii_digit(c)) return coordinate(state, lexer, 0);
  if (quotation_mark(c)) {
    if (valid[PRINTED_QUOTE_START])
      return cst ? missing_symbol(state, lexer) : printed_symbol(state, lexer);
    if (valid[QUOTE_START])
      return escaped_text(state, lexer, QUOTE_START, INVALID_QUOTE);
  }
  if (c == '`') {
    if (valid[SOURCE_TEXT])
      return escaped_text(state, lexer, SOURCE_TEXT, INVALID_SOURCE);
    if (valid[INVALID_CST_NODE]) return emit(lexer, INVALID_CST_NODE);
  }
  if (valid[WORD] && word_character(c, cst))
    return output_word(state, lexer, cst, valid, 0);
  if (valid[CST_TEXT] || (valid[OUTPUT_FRAGMENT] && c != '('))
    return fragment(lexer, cst);
  return missing_part(state, lexer, valid, false);
}

static bool line_break(State *state, TSLexer *lexer) {
  advance(lexer);
  ++state->row;
  lexer->mark_end(lexer);
  int32_t c = line_start(lexer);
  bool head = (state->flags & CST) ? ascii_digit(c) || c == ':' : c == ';';
  state->flags &= ~(uint32_t)LINE_HEAD;
  if (head && state->row > state->divider_row) state->flags |= LINE_HEAD;
  return emit(lexer, LAYOUT);
}

static bool scan(State *state, TSLexer *lexer, const bool *valid) {
  lexer->mark_end(lexer);
  if (valid[ERROR_SENTINEL]) return false;
  if (valid[START]) return start_document(state, lexer);
  if (state->flags & DAMAGED) return damaged_span(state, lexer);
  if (valid[SPELLING]) return span(state, lexer, &state->raw_left, SPELLING);
  if (valid[PREAMBLE] && state->raw_left)
    return span(state, lexer, &state->raw_left, PREAMBLE);
  if (valid[OPEN]) return open_case(state, lexer);
  if (valid[INPUT] && state->input_length && state->row > state->close_row)
    return span(state, lexer, &state->input_length, INPUT);
  if (valid[ATTRIBUTE_ARGUMENT] && !end_of_line(lexer))
    return attribute_argument(state, lexer);
  while (inline_space(lexer->lookahead) && lexer->lookahead != '\r')
    lexer->advance(lexer, true);
  lexer->mark_end(lexer);
  if (lexer->eof(lexer) || state->row == state->next_row) {
    if (missing_part(state, lexer, valid, true)) return true;
    if (valid[INCOMPLETE_HEADER_CLOSE])
      return emit(lexer, INCOMPLETE_HEADER_CLOSE);
    if (valid[LINE_END]) return emit(lexer, LINE_END);
    if (!valid[CASE_END]) return false;
    *state = (State){0};
    return emit(lexer, CASE_END);
  }
  bool carriage_return = lexer->lookahead == '\r';
  /* A missing token at CRLF belongs before both bytes. */
  if (carriage_return) advance(lexer);
  if (lexer->lookahead == '\n') {
    if (missing_part(state, lexer, valid, false)) return true;
    return valid[LINE_END] ? emit(lexer, LINE_END) : line_break(state, lexer);
  }
  if (carriage_return) return finish(lexer, LAYOUT);
  if (state->row <= state->divider_row) return case_token(state, lexer, valid);
  bool found = output_token(state, lexer, valid);
  /* Undecodable bytes before a lexeme leave it at the head of the line. */
  if (lexer->result_symbol != DAMAGED_START)
    state->flags &= ~(uint32_t)LINE_HEAD;
  return found;
}

void *tree_sitter_corpus_external_scanner_create(void) {
  return ts_calloc(1, sizeof(State));
}
void tree_sitter_corpus_external_scanner_destroy(void *payload) {
  ts_free(payload);
}
unsigned
tree_sitter_corpus_external_scanner_serialize(void *payload, char *buffer) {
  if (!payload) return 0;
  memcpy(buffer, payload, sizeof(State));
  return sizeof(State);
}
void tree_sitter_corpus_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  if (length == sizeof(State)) memcpy(payload, buffer, length);
  else memset(payload, 0, sizeof(State));
}
bool tree_sitter_corpus_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  State next = *(State *)payload;
  bool found = scan(&next, lexer, valid);
  /* Edits to later bytes of a multibyte lookahead must invalidate the token. */
  if (!lexer->eof(lexer) && lexer->lookahead >= 0x80) advance(lexer);
  if (!found) return false;
  *(State *)payload = next;
  return true;
}
