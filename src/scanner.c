#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <stdint.h>
#include <string.h>

enum {
  CST = 1,
  OPTIONAL_OUTPUT = 2,
  LINE_HEAD = 4,
  NO_MATCHING_DIVIDER = 8,
  PENDING_CHILD = 16,
  PENDING_REST = 32,
  AFTER_COMMENT = 64
};
#define NONE UINT32_MAX
#define BULLET 0x2022

// Keep fields unused in expected output last to trim serialized state.
typedef struct {
  uint32_t flags, row, next_row, first_pending_row, raw_left;
  uint32_t close_row, last_name_row, divider_row, input_length;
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

typedef struct {
  uint32_t length, closed_length, marker_length, text_length;
} LineTail;

typedef struct {
  TSLexer *lexer;
  uint32_t length;
  int32_t last, next;
  bool ahead;
} Reader;

typedef struct {
  int32_t quote;
  uint32_t depth;
  bool escaped, opened, settled;
} Siblings;

static bool high_surrogate(int32_t c) {
  return c >= 0xd800 && c <= 0xdbff;
}

static bool low_surrogate(int32_t c) {
  return c >= 0xdc00 && c <= 0xdfff;
}

static int32_t advance(TSLexer *lexer) {
  int32_t first = lexer->lookahead;
  lexer->advance(lexer, false);
  if (!high_surrogate(first)) return first;
  int32_t low = lexer->lookahead;
  if (!low_surrogate(low)) return first;
  lexer->advance(lexer, false);
  return 0x10000 + ((first - 0xd800) << 10) + (low - 0xdc00);
}

static bool pending_rest(const State *state) {
  return state->row > state->first_pending_row || (state->flags & PENDING_REST);
}

static bool pending_text(const State *state) {
  return state->row == state->first_pending_row || pending_rest(state);
}

static enum Token
issue_token(const State *state, enum Token invalid, bool incomplete) {
  return invalid + (incomplete || pending_rest(state));
}

static bool emit(TSLexer *lexer, enum Token token) {
  lexer->result_symbol = token;
  return true;
}

static bool finish(TSLexer *lexer, enum Token token) {
  lexer->mark_end(lexer);
  return emit(lexer, token);
}

static bool punctuation(TSLexer *lexer, enum Token token) {
  advance(lexer);
  return finish(lexer, token);
}

static bool end_of_file(TSLexer *lexer) {
  return !lexer->lookahead && lexer->eof(lexer);
}

static bool end_of_line(TSLexer *lexer) {
  return lexer->lookahead == '\n' || end_of_file(lexer);
}

static bool inline_space(int32_t c) {
  return set_contains(
    inline_space_ranges,
    sizeof(inline_space_ranges) / sizeof(*inline_space_ranges),
    c
  );
}

static bool undecodable(int32_t c) {
  return c == -1 || (c >= 0xd800 && c <= 0xdfff);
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
    !(cst && (c == BULLET || c == '`'));
}

static int32_t peek(const Reader *text) {
  return text->ahead ? text->next : text->lexer->lookahead;
}

static bool undecodable_ahead(Reader *text) {
  int32_t c = peek(text);
  if (!undecodable(c)) return false;
  if (text->ahead || !high_surrogate(c)) return true;
  text->next = advance(text->lexer);
  text->ahead = true;
  return undecodable(text->next);
}

static void take(Reader *text) {
  text->last = text->ahead ? text->next : advance(text->lexer);
  text->ahead = false;
  ++text->length;
}

static bool at_eof(const Reader *text) {
  return !text->ahead && end_of_file(text->lexer);
}

static bool at_line_end(const Reader *text) {
  return !text->ahead && end_of_line(text->lexer);
}

static bool word_ahead(const Reader *text, bool cst) {
  return !at_eof(text) && word_character(peek(text), cst);
}

static void skip_spaces(Reader *text) {
  while (inline_space(peek(text))) take(text);
}

static void skip_undecodable(Reader *text) {
  while (undecodable_ahead(text)) take(text);
}

static void skip_gap(Reader *text) {
  while (inline_space(peek(text)) || undecodable_ahead(text)) take(text);
}

static bool number_ahead(Reader *text) {
  return ascii_digit(peek(text)) || undecodable_ahead(text);
}

static void skip_number(Reader *text) {
  while (number_ahead(text)) take(text);
}

static uint32_t line_length(const Reader *text) {
  return text->length - (text->last == '\r' && peek(text) == '\n');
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
  if (line->failed || end_of_file(lexer)) return false;
  line->length = 0;
  line->ending = 0;
  while (!end_of_line(lexer)) {
    if (!append(line, advance(lexer))) {
      line->failed = true;
      return false;
    }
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

static bool marker_prefix(
  const Line *line,
  uint32_t width,
  uint32_t minimum,
  Suffix suffix
) {
  if (!width) return false;
  uint32_t length = line->length - width;
  return !length ||
    (width >= minimum &&
      length < suffix.length &&
      !memcmp(line->data + width, suffix.data, length * sizeof(*line->data)));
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
    if (text.start == text.end && line->ending) header->start = NONE;
    header->name_ended = text.ends_name;
  }
  return false;
}

static bool start_document(State *state, TSLexer *lexer) {
  Line line = {0}, selected = {0};
  Suffix suffix = {0};
  HeaderCandidate header = {.start = NONE};
  uint32_t offset = 0;
  bool complete = false;
  while (!(complete && suffix.length) && read_line(lexer, &line)) {
    uint32_t width = run_width(&line, '=');
    uint32_t length = line.length + line.ending;
    if (!suffix.length && width >= 3 && width < line.marker_length) {
      selected = line;
      line = (Line){0};
      suffix = marker_suffix(&selected, width);
      header = (HeaderCandidate){.start = offset};
      complete = false;
    } else if (!complete) {
      bool delimiter = matches_suffix(&line, width, suffix);
      complete = closes_header(&header, &line, delimiter, offset);
    }
    offset += length;
  }
  state->raw_left = header.start == NONE ? offset : header.start;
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
    if (!name_ended && !text.attribute && text.start < text.end)
      state->last_name_row = row;
  }
}

static void plan_body(State *state, TSLexer *lexer, Suffix suffix, Line *line) {
  Body body = {.divider_row = NONE}, before_header = body;
  HeaderCandidate next = {.start = NONE};
  uint32_t previous_ending = 0;
  for (uint32_t row = state->close_row + 1; read_line(lexer, line); ++row) {
    uint32_t equals = run_width(line, '=');
    bool delimiter = matches_suffix(line, equals, suffix);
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
    if (
      !line->ending &&
      row > body.divider_row &&
      (marker_prefix(line, width, body.divider_width, suffix) ||
        marker_prefix(line, equals, 3, suffix))
    )
      state->first_pending_row = row;
    body.length += line->length + line->ending;
    previous_ending = line->ending;
  }
  state->divider_row = body.divider_row;
  if (state->next_row == NONE && next.start != NONE && body.divider_row != NONE)
    state->first_pending_row = next.start;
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
      .next_row = NONE,
      .first_pending_row = NONE
    };
    if (suffix.length && suffix.data[0] == '-')
      state->flags |= NO_MATCHING_DIVIDER;
    plan_header(state, lexer, suffix, &line);
    plan_body(state, lexer, suffix, &line);
    ok = !line.failed;
  }
  ts_free(open.data);
  ts_free(line.data);
  return ok && emit(lexer, OPEN);
}

static bool
start(State *state, TSLexer *lexer, enum Token token, uint32_t length) {
  state->raw_left = length;
  return emit(lexer, token);
}

static bool
span(State *state, TSLexer *lexer, uint32_t *length, enum Token token) {
  uint32_t left = *length, rows = 0;
  *length = 0;
  for (uint32_t i = 0; i < left; ++i) {
    if (end_of_file(lexer)) return false;
    int32_t c = advance(lexer);
    if (undecodable(c)) return start(state, lexer, DAMAGED_START, left);
    if (c == '\n') ++rows;
  }
  state->row += rows;
  return finish(lexer, token);
}

static bool spelling_part(State *state, TSLexer *lexer, const bool *valid) {
  bool quoted = valid[QUOTE] || valid[ESCAPE];
  if (!state->raw_left) return !quoted && emit(lexer, DAMAGED_END);
  bool eof = end_of_file(lexer);
  bool line_end = eof || lexer->lookahead == '\n' || lexer->lookahead == '\r';
  if (valid[INVALID_QUOTE_CLOSE] && state->raw_left == 1 && line_end) {
    state->raw_left = 0;
    bool incomplete = eof || (state->flags & PENDING_CHILD);
    return emit(lexer, INVALID_QUOTE_CLOSE + incomplete);
  }
  if (eof) return false;
  int32_t first = advance(lexer);
  --state->raw_left;
  if (first == '\n') ++state->row;
  lexer->mark_end(lexer);
  if (valid[QUOTE] && (!valid[TEXT_FRAGMENT] || !state->raw_left))
    return emit(lexer, QUOTE);
  bool escape = valid[ESCAPE] && first == '\\';
  bool bad = undecodable(first);
  while (state->raw_left > (quoted ? 1u : 0u) && !end_of_file(lexer)) {
    if (
      valid[ESCAPE] &&
      !escape &&
      lexer->lookahead == '\\' &&
      state->raw_left > 2
    )
      break;
    int32_t c = advance(lexer);
    if (undecodable(c) != bad) break;
    if (c == '\n') ++state->row;
    --state->raw_left;
    lexer->mark_end(lexer);
    if (escape) return emit(lexer, ESCAPE);
  }
  return emit(lexer, bad ? DECODE : TEXT_FRAGMENT);
}

static LineTail line_tail(Reader *text) {
  LineTail tail = {.marker_length = text->length, .text_length = text->length};
  while (!at_line_end(text)) {
    take(text);
    if (text->last == ')') tail.closed_length = text->length;
    if (text->last != '\r') tail.marker_length = text->length;
    if (!inline_space(text->last)) tail.text_length = text->length;
  }
  tail.length = line_length(text);
  return tail;
}

static bool column_follows(Reader *text) {
  take(text);
  skip_spaces(text);
  bool damaged = undecodable_ahead(text);
  skip_undecodable(text);
  int32_t c = peek(text);
  return ascii_digit(c) || (damaged && (c == '-' || !word_ahead(text, true)));
}

static bool starts_comment_or_coordinate(Reader *text, bool cst) {
  skip_gap(text);
  int32_t c = peek(text);
  if (!cst) return c == ';';
  return ascii_digit(c) ||
    (c == ':' && (undecodable(text->last) || column_follows(text)));
}

static bool header_text(State *state, TSLexer *lexer) {
  Line line = {0};
  bool name = state->row <= state->last_name_row;
  uint32_t length = 0, offset = 0;
  for (uint32_t row = state->row; read_line(lexer, &line); ++row) {
    HeaderLine text = header_line(&line);
    if (text.attribute) break;
    length = offset + text.end;
    if (row >= state->last_name_row) break;
    offset += line.length + line.ending;
  }
  ts_free(line.data);
  return !line.failed &&
    length &&
    start(state, lexer, name ? TEST_NAME_START : HEADER_TEXT, length);
}

static bool attribute_argument(State *state, TSLexer *lexer) {
  LineTail tail = line_tail(&(Reader){.lexer = lexer});
  uint32_t length = tail.closed_length ? tail.closed_length - 1 : tail.length;
  if (length) return start(state, lexer, ATTRIBUTE_ARGUMENT, length);
  return !tail.length && emit(lexer, LINE_END);
}

static bool attribute_tail(State *state, TSLexer *lexer, const bool *valid) {
  Reader text = {.lexer = lexer};
  skip_undecodable(&text);
  bool isolated = at_line_end(&text) || inline_space(peek(&text));
  if (text.length && isolated && valid[DAMAGED_START])
    return start(state, lexer, DAMAGED_START, text.length);
  uint32_t length = line_tail(&text).text_length;
  bool pending = valid[INCOMPLETE_ATTRIBUTE_TAIL] && at_eof(&text);
  return start(
    state,
    lexer,
    pending ? INCOMPLETE_ATTRIBUTE_TAIL : ATTRIBUTE_TAIL,
    length
  );
}

static bool escaped_text(State *state, TSLexer *lexer, enum Token token) {
  Reader text = {.lexer = lexer};
  int32_t quote = peek(&text);
  bool escaped = false, closed = false;
  take(&text);
  while (!closed && !at_line_end(&text)) {
    take(&text);
    closed = text.last == quote && !escaped;
    escaped = text.last == '\\' && !escaped;
  }
  return start(state, lexer, token, line_length(&text) + !closed);
}

static bool read_sibling(Siblings *text, int32_t c) {
  if (text->quote) {
    if (c == text->quote && !text->escaped) text->quote = 0;
    text->escaped = c == '\\' && !text->escaped;
    return true;
  }
  bool named = text->opened && word_character(c, false);
  text->opened = c == '(' || (text->opened && inline_space(c));
  if (quotation_mark(c)) {
    text->quote = c;
    return !text->depth;
  }
  if (c == ')' && text->depth) --text->depth;
  else if (text->depth ? c == '(' : named) ++text->depth;
  text->settled |= c == '(' || c == ')' || c == ':';
  return true;
}

static bool printed_symbol(State *state, TSLexer *lexer, bool unexpected) {
  Reader text = {.lexer = lexer};
  int32_t quote = peek(&text);
  uint32_t end = 0, candidate = 0;
  bool enclosed = false;
  Siblings siblings = {0};
  take(&text);
  bool control = false;
  if (unexpected && quote == '\'' && peek(&text) == '\\') {
    take(&text);
    int32_t c = peek(&text);
    control = c == 'n' || c == 'r' || c == 't' || c == '0';
  }
  while (!at_line_end(&text)) {
    int32_t c = peek(&text);
    bool parenthesis = c == '(' || c == ')';
    if (end && enclosed && !parenthesis && c != quote) break;
    if (candidate && !read_sibling(&siblings, c)) break;
    take(&text);
    if (c == quote) {
      end = text.length;
      enclosed = false;
    } else if (parenthesis) enclosed = true;
    else if (!inline_space(c)) end = 0;
    else if (!candidate) candidate = end;
  }
  uint32_t length = end ? end : candidate;
  if (!length)
    return start(state, lexer, PRINTED_QUOTE_START, line_length(&text) + 1);
  if (!end && !siblings.settled && at_eof(&text)) state->flags |= PENDING_REST;
  enum Token token =
    control && length == 4 ? CONTROL_QUOTE_START : PRINTED_QUOTE_START;
  return start(state, lexer, token, length);
}

static bool starts_row(Reader *text) {
  skip_gap(text);
  bool number = undecodable(text->last) || ascii_digit(peek(text));
  skip_number(text);
  skip_gap(text);
  if (peek(text) != ':') return false;
  take(text);
  skip_spaces(text);
  number |= number_ahead(text);
  skip_gap(text);
  skip_number(text);
  skip_gap(text);
  return number && peek(text) == '-';
}

static bool missing_symbol(State *state, TSLexer *lexer) {
  Reader text = {.lexer = lexer};
  int32_t quote = peek(&text);
  uint32_t row = state->row, closed = 0, line_end = 0;
  take(&text);
  do {
    while (!at_line_end(&text)) {
      take(&text);
      if (text.last == quote) closed = text.length;
    }
    line_end = line_length(&text);
    if (at_eof(&text) || quote == '\'' || ++row == state->next_row) break;
    take(&text);
  } while (!starts_row(&text));
  if (closed && at_eof(&text)) state->flags |= PENDING_REST;
  return start(
    state,
    lexer,
    quote == '\'' ? SINGLE_QUOTE_START : PRINTED_QUOTE_START,
    closed ? closed : line_end + 1
  );
}

static bool missing_marker(Reader *text) {
  skip_gap(text);
  if (peek(text) != ':') return false;
  take(text);
  skip_spaces(text);
  if (at_line_end(text)) return true;
  skip_gap(text);
  return quotation_mark(peek(text));
}

static void skip_layout_and_comments(Reader *text) {
  skip_spaces(text);
  while (peek(text) == '\n') {
    take(text);
    skip_spaces(text);
    if (peek(text) == ';')
      while (!at_line_end(text)) take(text);
  }
}

// Edits past the comment run must invalidate its first comment.
static bool comment(State *state, TSLexer *lexer) {
  advance(lexer);
  lexer->mark_end(lexer);
  Reader text = {.lexer = lexer};
  uint32_t length = line_tail(&text).length;
  if (!(state->flags & AFTER_COMMENT)) {
    skip_layout_and_comments(&text);
    skip_gap(&text);
  }
  state->flags |= AFTER_COMMENT;
  return start(state, lexer, COMMENT, length);
}

static bool
output_word(State *state, Reader *text, const bool *valid, bool cst) {
  TSLexer *lexer = text->lexer;
  int32_t word[sizeof("UNEXPECTED") - 1];
  bool damaged = text->length, number = valid[INTEGER];
  while (word_ahead(text, cst)) {
    if (text->length < sizeof(word) / sizeof(*word))
      word[text->length] = peek(text);
    take(text);
    bool bad = undecodable(text->last);
    damaged |= bad;
    number &= bad || ascii_digit(text->last);
  }
  uint32_t length = text->length;
  if (!damaged) lexer->mark_end(lexer);
  if (number) {
    skip_layout_and_comments(text);
    if (peek(text) != ':') {
      if (damaged) return start(state, lexer, DAMAGED_INTEGER, length);
      return emit(lexer, INTEGER);
    }
  }
  bool type = valid[MISSING_NAME] || valid[UNEXPECTED_NAME];
  if (!cst && !type && !valid[PRINTED_QUOTE_START]) {
    skip_layout_and_comments(text);
    if (at_eof(text) || (pending_text(state) && peek(text) != ':'))
      state->flags |= PENDING_CHILD;
  }
  if (damaged) return start(state, lexer, DAMAGED_WORD, length);
  bool missing = spells(word, length, "MISSING");
  if (valid[MISSING_NAME] && missing) return emit(lexer, MISSING_NAME);
  if (valid[UNEXPECTED_NAME] && spells(word, length, "UNEXPECTED"))
    return emit(lexer, UNEXPECTED_NAME);
  if (valid[MISSING_MARKER] && missing) {
    if (missing_marker(text)) return emit(lexer, MISSING_MARKER);
    if (at_eof(text)) state->flags |= PENDING_REST;
  }
  return emit(lexer, WORD);
}

static bool coordinate(State *state, Reader *text) {
  bool damaged = text->length;
  while (ascii_digit(peek(text))) take(text);
  if (!damaged && !undecodable(peek(text))) return finish(text->lexer, INTEGER);
  skip_number(text);
  return start(state, text->lexer, DAMAGED_INTEGER, text->length);
}

static bool fragment(const State *state, Reader *text, bool cst) {
  TSLexer *lexer = text->lexer;
  bool close = !cst && peek(text) == ')';
  enum Token token = cst ? CST_TEXT : OUTPUT_FRAGMENT;
  if (pending_text(state)) token = INCOMPLETE_FRAGMENT;
  take(text);
  while (!close && !end_of_line(lexer)) {
    int32_t c = lexer->lookahead;
    if (inline_space(c) || (!cst && (c == '(' || c == ')'))) break;
    if (undecodable(c)) {
      if (!high_surrogate(c)) break;
      lexer->mark_end(lexer);
      if (undecodable(advance(lexer))) return emit(lexer, token);
      continue;
    }
    advance(lexer);
  }
  return finish(lexer, token);
}

static bool missing_part(
  const State *state,
  Reader *text,
  const bool *valid,
  bool boundary,
  enum Token *token
) {
  int32_t c = peek(text);
  bool eof = at_eof(text), line_end = eof || c == '\n';
  const struct {
    enum Token invalid;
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
    bool incomplete = eof &&
      !(parts[i].invalid == INVALID_DIVIDER &&
        (state->flags & NO_MATCHING_DIVIDER));
    enum Token part = issue_token(state, parts[i].invalid, incomplete);
    if (parts[i].missing && valid[part]) {
      *token = part;
      return true;
    }
  }
  return false;
}

static bool
name_follows(Reader *text, const bool *valid, bool cst, bool number) {
  skip_spaces(text);
  int32_t c = peek(text);
  if (!cst) return c != ':';
  return word_ahead(text, cst) ||
    quotation_mark(c) ||
    (c == BULLET && valid[ERROR_MARKER]) ||
    (c == ':' && number && column_follows(text));
}

static bool undecodable_run(
  State *state,
  Reader *text,
  const bool *valid,
  bool cst,
  bool number
) {
  TSLexer *lexer = text->lexer;
  enum Token part;
  bool missing = missing_part(state, text, valid, false, &part);
  skip_undecodable(text);
  uint32_t length = text->length;
  int32_t c = peek(text);
  if (valid[DAMAGED_COLON]) {
    bool colon = !missing && !valid[DAMAGED_START];
    if (!colon) {
      skip_gap(text);
      colon = peek(text) == ':';
    }
    if (colon) return start(state, lexer, DAMAGED_COLON, length);
    if (!missing) return start(state, lexer, DAMAGED_START, length);
    bool eof = at_eof(text);
    return emit(lexer, issue_token(state, INVALID_POSITION_SEPARATOR, eof));
  }
  if (number && (c == ':' || ascii_digit(c))) return coordinate(state, text);
  bool column = number && !valid[INVALID_POSITION_ROW];
  if (column) {
    if (missing) {
      if (c != '-' && word_ahead(text, cst)) return emit(lexer, part);
      skip_gap(text);
      if (!ascii_digit(peek(text)))
        return start(state, lexer, DAMAGED_INTEGER, length);
    }
    return start(state, lexer, DAMAGED_START, length);
  }
  if (c == ':' || (word_ahead(text, cst) && (c != '-' || !valid[HYPHEN]))) {
    if (valid[DAMAGED_WORD]) return output_word(state, text, valid, cst);
    if (missing) return emit(lexer, part);
  }
  bool name = valid[DAMAGED_WORD] &&
    !(valid[DAMAGED_START] && name_follows(text, valid, cst, number));
  return start(state, lexer, name ? DAMAGED_WORD : DAMAGED_START, length);
}

static bool delimiter_line(State *state, TSLexer *lexer, enum Token token) {
  uint32_t row = state->row;
  if (state->first_pending_row < row) {
    state->flags |= PENDING_REST;
    state->first_pending_row = NONE;
  } else if (state->first_pending_row != NONE) {
    state->first_pending_row -= row;
  }
  if (state->next_row != NONE) state->next_row -= row;
  if (state->divider_row != NONE) state->divider_row -= row;
  state->row = state->close_row = state->last_name_row = 0;
  LineTail tail = line_tail(&(Reader){.lexer = lexer});
  return start(state, lexer, token, tail.marker_length);
}

static bool case_token(State *state, TSLexer *lexer, const bool *valid) {
  if (valid[CLOSE] && state->row == state->close_row)
    return delimiter_line(state, lexer, CLOSE);
  enum Token divider = (state->flags & CST) ? CST_DIVIDER : DIVIDER;
  if (valid[divider]) return delimiter_line(state, lexer, divider);
  if (valid[TEST_NAME_START] || valid[HEADER_TEXT])
    return header_text(state, lexer);
  return valid[ATTRIBUTE_TAIL] && attribute_tail(state, lexer, valid);
}

static bool output_token(State *state, TSLexer *lexer, const bool *valid) {
  Reader text = {.lexer = lexer};
  int32_t c = peek(&text);
  bool cst = (state->flags & CST) != 0;
  bool line_head = (state->flags & LINE_HEAD) != 0;
  state->flags &= ~(uint32_t)PENDING_CHILD;
  if (c == '(' && valid[PENDING_TREE_START] && pending_rest(state))
    return emit(lexer, PENDING_TREE_START);
  if (c == ';' && line_head) return comment(state, lexer);
  if (c == ':' && valid[COLON]) return punctuation(lexer, COLON);
  if (c == '-' && valid[HYPHEN]) return punctuation(lexer, HYPHEN);
  if (c == BULLET && valid[ERROR_MARKER])
    return punctuation(lexer, ERROR_MARKER);
  if (c == ';' && valid[SEMICOLON]) {
    if (pending_text(state)) state->flags |= PENDING_CHILD;
    return punctuation(lexer, SEMICOLON);
  }
  bool number = cst && valid[INTEGER] && (line_head || !valid[CASE_END]);
  if (c == ':' && number && valid[INVALID_POSITION_ROW]) {
    enum Token issue = INVALID_FIELD_NAME;
    if (line_head || column_follows(&text)) issue = INVALID_POSITION_ROW;
    else if (valid[INVALID_END_POSITION]) issue = INVALID_END_POSITION;
    return valid[issue] && emit(lexer, issue_token(state, issue, false));
  }
  if (c == ':' && valid[INVALID_FIELD_NAME])
    return emit(lexer, issue_token(state, INVALID_FIELD_NAME, false));
  if (undecodable_ahead(&text))
    return undecodable_run(state, &text, valid, cst, number);
  if (number && ascii_digit(c)) return coordinate(state, &text);
  bool source = c == '`' && valid[SOURCE_TEXT];
  if ((quotation_mark(c) || source) && pending_text(state))
    state->flags |= PENDING_CHILD;
  if (quotation_mark(c)) {
    if (valid[PRINTED_QUOTE_START])
      return cst ? missing_symbol(state, lexer)
                 : printed_symbol(state, lexer, valid[CONTROL_QUOTE_START]);
    enum Token token = c == '\'' ? SINGLE_QUOTE_START : DOUBLE_QUOTE_START;
    if (valid[token]) return escaped_text(state, lexer, token);
  }
  if (source) return escaped_text(state, lexer, SOURCE_TEXT);
  if (c == '`' && valid[INVALID_CST_NODE])
    return emit(lexer, issue_token(state, INVALID_CST_NODE, false));
  if (valid[WORD] && word_character(c, cst))
    return output_word(state, &text, valid, cst);
  if (valid[CST_TEXT] || (valid[OUTPUT_FRAGMENT] && c != '('))
    return fragment(state, &text, cst);
  enum Token part;
  return missing_part(state, &text, valid, false, &part) && emit(lexer, part);
}

// LAYOUT lets the parser reconsider the first token after comments.
static bool output_lexeme(
  State *state,
  TSLexer *lexer,
  const bool *valid,
  bool line_start
) {
  if (line_start) {
    bool cst = (state->flags & CST) != 0;
    if (!cst && lexer->lookahead == ';') return comment(state, lexer);
    bool after_comment = (state->flags & AFTER_COMMENT) != 0;
    state->flags &= ~(uint32_t)(AFTER_COMMENT | LINE_HEAD);
    Reader text = {.lexer = lexer};
    if (starts_comment_or_coordinate(&text, cst)) state->flags |= LINE_HEAD;
    if (after_comment || text.length || text.ahead) return emit(lexer, LAYOUT);
  }
  if (!output_token(state, lexer, valid)) return false;
  if (state->row == state->first_pending_row) state->flags |= PENDING_REST;
  if (lexer->result_symbol != DAMAGED_START)
    state->flags &= ~(uint32_t)LINE_HEAD;
  return true;
}

static bool skip_blanks(TSLexer *lexer) {
  bool carriage_return = false;
  for (;;) {
    while (inline_space(lexer->lookahead) && lexer->lookahead != '\r')
      lexer->advance(lexer, true);
    lexer->mark_end(lexer);
    if (lexer->lookahead != '\r') return carriage_return;
    lexer->advance(lexer, true);
    if (lexer->lookahead == '\n') return carriage_return;
    carriage_return = true;
  }
}

static bool lexeme(State *state, TSLexer *lexer, const bool *valid) {
  Reader text = {.lexer = lexer};
  enum Token part;
  bool layout = skip_blanks(lexer), line_start = lexer->lookahead == '\n';
  if (line_start) {
    if (missing_part(state, &text, valid, false, &part))
      return emit(lexer, part);
    if (valid[LINE_END]) return emit(lexer, LINE_END);
  }
  while (lexer->lookahead == '\n') {
    lexer->advance(lexer, true);
    ++state->row;
    if (valid[INPUT] && state->input_length) {
      lexer->mark_end(lexer);
      return span(state, lexer, &state->input_length, INPUT);
    }
    skip_blanks(lexer);
  }
  if (end_of_file(lexer) || state->row == state->next_row) {
    if (missing_part(state, &text, valid, true, &part))
      return emit(lexer, part);
    if (valid[INCOMPLETE_HEADER_CLOSE])
      return emit(lexer, INCOMPLETE_HEADER_CLOSE);
    if (valid[LINE_END]) return emit(lexer, LINE_END);
    if (!valid[CASE_END]) return false;
    *state = (State){0};
    return emit(lexer, CASE_END);
  }
  bool found = state->row > state->divider_row
    ? output_lexeme(state, lexer, valid, line_start)
    : case_token(state, lexer, valid);
  return found || ((layout || line_start) && emit(lexer, LAYOUT));
}

static bool scan(State *state, TSLexer *lexer, const bool *valid) {
  lexer->mark_end(lexer);
  if (valid[ERROR_SENTINEL]) return false;
  if (valid[START]) return start_document(state, lexer);
  if (valid[QUOTE] || valid[ESCAPE] || valid[DECODE] || valid[DAMAGED_END])
    return spelling_part(state, lexer, valid);
  if (valid[EMPTY_COMMENT] && !state->raw_left)
    return emit(lexer, EMPTY_COMMENT);
  if (valid[SPELLING]) return span(state, lexer, &state->raw_left, SPELLING);
  if (valid[PENDING_CHILD_END] && (state->flags & PENDING_CHILD))
    return emit(lexer, PENDING_CHILD_END);
  if (valid[PREAMBLE] && state->raw_left)
    return span(state, lexer, &state->raw_left, PREAMBLE);
  if (valid[OPEN]) return open_case(state, lexer);
  if (valid[ATTRIBUTE_ARGUMENT] && !end_of_line(lexer))
    return attribute_argument(state, lexer);
  return lexeme(state, lexer, valid);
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
  const uint32_t *fields = payload;
  unsigned count = sizeof(State) / sizeof(*fields);
  while (count && !fields[count - 1]) --count;
  memcpy(buffer, fields, count * sizeof(*fields));
  return count * sizeof(*fields);
}
void tree_sitter_corpus_external_scanner_deserialize(
  void *payload,
  const char *buffer,
  unsigned length
) {
  if (!payload) return;
  *(State *)payload = (State){0};
  if (length && length <= sizeof(State)) memcpy(payload, buffer, length);
}
bool tree_sitter_corpus_external_scanner_scan(
  void *payload,
  TSLexer *lexer,
  const bool *valid
) {
  if (!payload) return false;
  State next = *(State *)payload;
  bool found = scan(&next, lexer, valid);
  if (lexer->lookahead >= 0x80) advance(lexer);
  if (!found) return false;
  *(State *)payload = next;
  return true;
}
