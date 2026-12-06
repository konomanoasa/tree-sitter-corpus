#include "tokens.h"
#include "tree_sitter/alloc.h"
#include "tree_sitter/parser.h"

#include <stdint.h>
#include <string.h>

enum {
  STARTED = 1,
  ACTIVE = 2,
  CST = 4,
  OPTIONAL_OUTPUT = 8,
  IN_CST_ROW = 16,
  DAMAGED = 32,
  LINE_COMMENT = 64,
  LINE_ROW = 128,
  LINE_HEAD = LINE_COMMENT | LINE_ROW
};
#define NO_ROW UINT32_MAX

typedef struct {
  uint32_t flags, prefix, row, close_row, divider_row, next_row;
  uint32_t close_length, divider_length;
  uint32_t name_length, input_length, raw_left;
} State;

typedef struct {
  int32_t *data;
  size_t capacity;
  uint32_t length, ending, marker_length;
} Line;

typedef struct {
  uint32_t row, width, input_length;
} Divider;

static void advance(TSLexer *lexer) {
  lexer->advance(lexer, false);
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
  line->length = 0;
  line->ending = 0;
  while (!lexer->eof(lexer) && lexer->lookahead != '\n') {
    if (!append(line, lexer->lookahead)) return false;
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

static uint32_t matching_width(
  const Line *line,
  int32_t c,
  const Line *open,
  uint32_t open_width
) {
  uint32_t suffix_length = open->marker_length - open_width;
  if (
    line->marker_length < suffix_length ||
    line->marker_length - suffix_length < 3
  )
    return 0;
  uint32_t width = line->marker_length - suffix_length;
  for (uint32_t i = 0; i < width; ++i)
    if (line->data[i] != c) return 0;
  if (
    suffix_length &&
    memcmp(
      line->data + width,
      open->data + open_width,
      suffix_length * sizeof(*open->data)
    )
  )
    return 0;
  return width;
}

static bool start_document(State *state, TSLexer *lexer, Line *line) {
  uint32_t first = NO_ROW, offset = 0;
  while (!lexer->eof(lexer)) {
    if (!read_line(lexer, line)) return false;
    uint32_t width = run_width(line, '=');
    if (width >= 3) {
      if (first == NO_ROW) first = offset;
      if (width < line->marker_length) {
        first = offset;
        break;
      }
    }
    offset += line->length + line->ending;
  }
  state->flags = STARTED;
  state->prefix = first == NO_ROW ? offset : first;
  return true;
}

static bool
line_word(const Line *line, uint32_t start, uint32_t end, const char *word) {
  if (end - start != strlen(word)) return false;
  for (uint32_t i = start; i < end; ++i)
    if (line->data[i] != word[i - start]) return false;
  return true;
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

static bool attribute(const Line *line, uint32_t *flags) {
  uint32_t start = 0, end = line->length;
  while (start < end && inline_space(line->data[start])) ++start;
  while (end > start && inline_space(line->data[end - 1])) --end;
  if (start == end || line->data[start++] != ':') return false;
  uint32_t name_end = start;
  while (name_end < end && line->data[name_end] != '(') ++name_end;
  if (line_word(line, start, name_end, "cst")) *flags |= CST;
  else if (
    line_word(line, start, name_end, "error") ||
    line_word(line, start, name_end, "skip")
  )
    *flags |= OPTIONAL_OUTPUT;
  else
    return line_word(line, start, name_end, "language") ||
      line_word(line, start, name_end, "platform") ||
      line_word(line, start, name_end, "fail-fast");
  return true;
}

static bool plan_case(
  State *state,
  TSLexer *lexer,
  const Line *open,
  uint32_t open_width,
  Line *line
) {
  uint32_t row = 1, offset = 0, previous_ending = 0;
  bool attributes = false;
  uint32_t name_start = UINT32_MAX;
  *state = (State){
    .flags = STARTED | ACTIVE,
    .close_row = NO_ROW,
    .next_row = NO_ROW,
    .divider_row = NO_ROW
  };
  while (!lexer->eof(lexer)) {
    if (!read_line(lexer, line)) return false;
    if (matching_width(line, '=', open, open_width)) {
      state->close_length = line->marker_length;
      state->close_row = row++;
      break;
    }
    if (attribute(line, &state->flags)) attributes = true;
    if (!attributes) {
      for (uint32_t i = 0; i < line->length; ++i) {
        if (inline_space(line->data[i])) continue;
        if (name_start == UINT32_MAX) name_start = offset + i;
        state->name_length = offset + i + 1 - name_start;
      }
    }
    offset += line->length + line->ending;
    ++row;
  }
  offset = 0;
  Divider best = {.row = NO_ROW}, before_header = best;
  uint32_t pending = NO_ROW, pending_offset = 0;
  bool next_header = false;
  while (!lexer->eof(lexer)) {
    if (!read_line(lexer, line)) return false;
    if (matching_width(line, '=', open, open_width)) {
      if (pending != NO_ROW) {
        next_header = true;
        break;
      }
      pending = row;
      pending_offset = offset;
      before_header = best;
    }
    uint32_t width = matching_width(line, '-', open, open_width);
    if (width && width >= best.width)
      best = (Divider){row, width, offset - previous_ending};
    offset += line->length + line->ending;
    previous_ending = line->ending;
    ++row;
  }
  if (next_header) {
    state->next_row = pending;
    offset = pending_offset;
    best = before_header;
  }
  state->divider_row = best.row;
  state->divider_length = best.width + (open->marker_length - open_width);
  state->input_length = best.row == NO_ROW ? offset : best.input_length;
  return true;
}

static bool open_case(State *state, TSLexer *lexer) {
  Line open = {0}, line = {0};
  bool ok = read_line(lexer, &open);
  uint32_t width = run_width(&open, '=');
  if (ok && width >= 3) ok = plan_case(state, lexer, &open, width, &line);
  else ok = false;
  if (ok) state->raw_left = open.marker_length;
  ts_free(open.data);
  ts_free(line.data);
  return ok;
}

static bool emit(TSLexer *lexer, enum TokenType token) {
  lexer->result_symbol = token;
  return true;
}

static bool finish(TSLexer *lexer, enum TokenType token) {
  lexer->mark_end(lexer);
  return emit(lexer, token);
}

static bool
span(State *state, TSLexer *lexer, uint32_t length, enum TokenType token) {
  uint32_t rows = 0;
  for (uint32_t i = 0; i < length; ++i) {
    if (lexer->eof(lexer)) return false;
    if (lexer->lookahead == -1) {
      /* Replay the lexeme to preserve its byte ranges. */
      state->raw_left = length;
      state->flags |= DAMAGED;
      return emit(lexer, DAMAGED_START);
    }
    if (lexer->lookahead == '\n') ++rows;
    advance(lexer);
  }
  state->row += rows;
  return finish(lexer, token);
}

static uint32_t
line_remainder(TSLexer *lexer, int32_t closing, uint32_t *last_close) {
  uint32_t length = 0;
  int32_t last = 0;
  while (!lexer->eof(lexer) && lexer->lookahead != '\n') {
    last = lexer->lookahead;
    if (last_close && last == closing) *last_close = length;
    advance(lexer);
    ++length;
  }
  return length - (lexer->lookahead == '\n' && last == '\r');
}

static bool line_token(State *state, TSLexer *lexer, enum TokenType token) {
  state->raw_left = line_remainder(lexer, 0, NULL);
  return emit(lexer, token);
}

static bool damaged_span(State *state, TSLexer *lexer, const bool *valid) {
  if (!state->raw_left && valid[DAMAGED_END]) {
    state->flags &= ~(uint32_t)DAMAGED;
    return emit(lexer, DAMAGED_END);
  }
  bool bad = lexer->lookahead == -1;
  enum TokenType token = bad ? DECODE : TEXT_FRAGMENT;
  if (!valid[token] || !state->raw_left || lexer->eof(lexer)) return false;
  do {
    if (lexer->lookahead == '\n') ++state->row;
    advance(lexer);
    --state->raw_left;
  } while (
    state->raw_left && !lexer->eof(lexer) && (lexer->lookahead == -1) == bad
  );
  return finish(lexer, token);
}

static bool end_of_line(TSLexer *lexer) {
  return lexer->eof(lexer) || lexer->lookahead == '\n';
}

static bool quoted_symbol(State *state, TSLexer *lexer, bool printed) {
  int32_t quote = lexer->lookahead;
  uint32_t length = 1, candidate = 0;
  bool escaped = false;
  advance(lexer);
  while (!end_of_line(lexer)) {
    int32_t c = lexer->lookahead;
    advance(lexer);
    ++length;
    if (c == '\r' && lexer->lookahead == '\n') {
      --length;
      break;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (!printed && c == '\\') escaped = true;
    if (c == quote) {
      uint32_t end = length;
      if (printed) {
        while (inline_space(lexer->lookahead)) {
          advance(lexer);
          ++length;
        }
        if (
          !end_of_line(lexer) &&
          lexer->lookahead != ')' &&
          lexer->lookahead != '(' &&
          lexer->lookahead != '`'
        ) {
          if (end < length && !candidate) candidate = end;
          continue;
        }
      }
      state->raw_left = end;
      return emit(lexer, printed ? PRINTED_QUOTE_START : QUOTE_START);
    }
  }
  if (candidate) {
    state->raw_left = candidate;
    return emit(lexer, PRINTED_QUOTE_START);
  }
  state->raw_left = length;
  return emit(lexer, lexer->eof(lexer) ? INCOMPLETE_QUOTE : INVALID_QUOTE);
}

static bool display_text(State *state, TSLexer *lexer) {
  uint32_t last_close = 0;
  uint32_t length = line_remainder(lexer, '`', &last_close);
  state->raw_left = last_close ? last_close + 1 : length;
  if (last_close) return emit(lexer, SOURCE_TEXT);
  return emit(
    lexer,
    lexer->eof(lexer) ? INCOMPLETE_SOURCE_TEXT : INVALID_SOURCE_TEXT
  );
}

static bool attribute_argument(State *state, TSLexer *lexer) {
  uint32_t last_close = UINT32_MAX;
  uint32_t length = line_remainder(lexer, ')', &last_close);
  state->raw_left = last_close == UINT32_MAX ? length : last_close;
  return emit(
    lexer,
    state->raw_left ? ATTRIBUTE_ARGUMENT : INVALID_ATTRIBUTE_ARGUMENT
  );
}

static bool word_character(int32_t c, bool cst) {
  return !inline_space(c) &&
    c != '\n' &&
    c != ':' &&
    c != '(' &&
    c != ')' &&
    c != '"' &&
    c != '\'' &&
    c != ';' &&
    !(cst && c == 0x2022);
}

static bool missing_marker(TSLexer *lexer) {
  lexer->mark_end(lexer);
  advance(lexer);
  while (inline_space(lexer->lookahead)) advance(lexer);
  if (lexer->lookahead == 0x2022) return false;
  while (!lexer->eof(lexer) && word_character(lexer->lookahead, true))
    advance(lexer);
  if (lexer->lookahead == ':') return false;
  while (inline_space(lexer->lookahead)) advance(lexer);
  return lexer->lookahead != '`' && emit(lexer, MISSING_MARKER);
}

static bool
output_word(State *state, TSLexer *lexer, bool cst, bool check_marker) {
  static const char marker[] = "MISSING";
  uint32_t length = 0;
  bool special = false;
  while (!lexer->eof(lexer) && word_character(lexer->lookahead, cst)) {
    if (
      check_marker &&
      (length >= sizeof(marker) - 1 || lexer->lookahead != marker[length])
    )
      check_marker = false;
    if (lexer->lookahead == -1 || lexer->lookahead == 0) special = true;
    ++length;
    advance(lexer);
  }
  if (check_marker && length == sizeof(marker) - 1 && lexer->lookahead == ':')
    return missing_marker(lexer);
  if (!special) return false;
  state->raw_left = length;
  return emit(lexer, SPECIAL_WORD);
}

static bool ascii_digit(int32_t c) {
  return c >= '0' && c <= '9';
}

static bool
coordinate_integer(State *state, TSLexer *lexer, enum TokenType token) {
  uint32_t length = 0;
  bool has_digit = false;
  do {
    has_digit |= ascii_digit(lexer->lookahead);
    ++length;
    advance(lexer);
  } while (ascii_digit(lexer->lookahead) || lexer->lookahead == -1);
  if (token == CST_ROW) {
    if (!has_digit && lexer->lookahead != ':') return finish(lexer, DECODE);
    state->flags |= IN_CST_ROW;
  }
  state->raw_left = length;
  return emit(lexer, token);
}

static bool
missing_part(State *state, TSLexer *lexer, const bool *valid, bool boundary) {
  bool eof = lexer->eof(lexer);
  bool line_end = end_of_line(lexer);
  if (state->flags & IN_CST_ROW) {
    int32_t c = lexer->lookahead;
    bool digit = ascii_digit(c);
    if (line_end && valid[CST_ROW_END]) {
      state->flags &= ~(uint32_t)IN_CST_ROW;
      return emit(lexer, CST_ROW_END);
    }
    if (!inline_space(c)) {
      if (c != ':' && valid[INVALID_POSITION_SEPARATOR + eof])
        return emit(lexer, INVALID_POSITION_SEPARATOR + eof);
      if (!digit && valid[INVALID_POSITION_COLUMN + eof])
        return emit(lexer, INVALID_POSITION_COLUMN + eof);
      if (c != '-' && valid[INVALID_RANGE_SEPARATOR + eof])
        return emit(lexer, INVALID_RANGE_SEPARATOR + eof);
      if (!digit && valid[INVALID_END_POSITION + eof])
        return emit(lexer, INVALID_END_POSITION + eof);
      if (line_end && valid[INVALID_CST_NODE + eof])
        return emit(lexer, INVALID_CST_NODE + eof);
    }
  }
  bool close = lexer->lookahead == ')';
  if (
    (boundary || lexer->lookahead == ':' || state->row == state->close_row) &&
    !state->name_length &&
    valid[INVALID_TEST_NAME + eof]
  )
    return emit(lexer, INVALID_TEST_NAME + eof);
  if (eof && state->close_row == NO_ROW) {
    if (valid[INCOMPLETE_HEADER_CLOSE])
      return emit(lexer, INCOMPLETE_HEADER_CLOSE);
    if (valid[UNFINISHED_HEADER]) return emit(lexer, UNFINISHED_HEADER);
  }
  if (line_end && valid[INVALID_ATTRIBUTE_PARAMETERS + eof])
    return emit(lexer, INVALID_ATTRIBUTE_PARAMETERS + eof);
  if ((line_end || close) && valid[INVALID_ATTRIBUTE_ARGUMENT + eof])
    return emit(lexer, INVALID_ATTRIBUTE_ARGUMENT + eof);
  if (line_end && valid[INVALID_ATTRIBUTE_CLOSE + eof])
    return emit(lexer, INVALID_ATTRIBUTE_CLOSE + eof);
  if (boundary && state->divider_row == NO_ROW && valid[INVALID_DIVIDER + eof])
    return emit(lexer, INVALID_DIVIDER + eof);
  if (boundary && valid[INVALID_EXPECTED_OUTPUT + eof])
    return emit(lexer, INVALID_EXPECTED_OUTPUT + eof);
  if (
    (boundary ||
      close ||
      lexer->lookahead == '(' ||
      lexer->lookahead == ':' ||
      lexer->lookahead == ';' ||
      lexer->lookahead == '"' ||
      lexer->lookahead == '\'') &&
    valid[INVALID_NODE_TYPE + eof]
  )
    return emit(lexer, INVALID_NODE_TYPE + eof);
  if (
    (
      boundary ||
      (!line_end && !inline_space(lexer->lookahead) && lexer->lookahead != '(')
    ) &&
    valid[INVALID_FIELD_CHILD + eof]
  )
    return emit(lexer, INVALID_FIELD_CHILD + eof);
  if (boundary && valid[INVALID_NODE_CLOSE + eof])
    return emit(lexer, INVALID_NODE_CLOSE + eof);
  return false;
}

static bool scan(State *state, TSLexer *lexer, const bool *valid) {
  lexer->mark_end(lexer);
  if (valid[ERROR_SENTINEL]) return false;
  if (!(state->flags & STARTED) && valid[START]) {
    Line line = {0};
    bool ok = start_document(state, lexer, &line);
    ts_free(line.data);
    return ok && emit(lexer, START);
  }
  if (state->flags & DAMAGED) return damaged_span(state, lexer, valid);
  if (state->raw_left && valid[SPELLING]) {
    uint32_t length = state->raw_left;
    state->raw_left = 0;
    return span(state, lexer, length, SPELLING);
  }
  if (state->prefix && valid[PREAMBLE]) {
    uint32_t length = state->prefix;
    state->prefix = 0;
    return span(state, lexer, length, PREAMBLE);
  }
  bool active = (state->flags & ACTIVE) != 0;
  bool boundary =
    lexer->eof(lexer) || (active && state->row == state->next_row);
  if (active && boundary && valid[CASE_END]) {
    state->flags = STARTED;
    return emit(lexer, CASE_END);
  }
  if (!active && valid[OPEN] && lexer->lookahead == '=')
    return open_case(state, lexer) && emit(lexer, OPEN);
  if (active) {
    if (
      valid[TEST_NAME] &&
      state->row &&
      state->name_length &&
      !inline_space(lexer->lookahead) &&
      !end_of_line(lexer)
    ) {
      uint32_t length = state->name_length;
      state->name_length = 0;
      return span(state, lexer, length, TEST_NAME);
    }
    if (
      valid[CLOSE] && state->row == state->close_row && lexer->lookahead == '='
    ) {
      state->raw_left = state->close_length;
      return emit(lexer, CLOSE);
    }
    if (
      valid[INPUT] &&
      state->close_row != NO_ROW &&
      state->row == state->close_row + 1 &&
      state->input_length
    ) {
      uint32_t length = state->input_length;
      state->input_length = 0;
      return span(state, lexer, length, INPUT);
    }
    if (state->row == state->divider_row && lexer->lookahead == '-') {
      enum TokenType divider = (state->flags & OPTIONAL_OUTPUT)
        ? ((state->flags & CST) ? OPTIONAL_CST_DIVIDER : OPTIONAL_DIVIDER)
        : (state->flags & CST) ? CST_DIVIDER
                               : DIVIDER;
      if (valid[divider]) {
        state->raw_left = state->divider_length;
        return emit(lexer, divider);
      }
    }
    if (
      valid[COMMENT] &&
      state->row > state->divider_row &&
      (state->flags & LINE_COMMENT) &&
      lexer->lookahead == ';'
    )
      return line_token(state, lexer, COMMENT);
  }
  if (
    active &&
    valid[HEADER_TEXT] &&
    state->row &&
    state->row < state->close_row &&
    !boundary &&
    !inline_space(lexer->lookahead) &&
    lexer->lookahead != '\n'
  ) {
    Line line = {0};
    uint32_t flags = 0;
    bool text = read_line(lexer, &line) && !attribute(&line, &flags);
    if (text) state->raw_left = line.length;
    ts_free(line.data);
    return text && emit(lexer, HEADER_TEXT);
  }
  if (
    active && valid[ATTRIBUTE_ARGUMENT] && !boundary && lexer->lookahead != '\n'
  )
    return attribute_argument(state, lexer);
  if (
    active &&
    valid[ATTR_TAIL] &&
    !boundary &&
    !inline_space(lexer->lookahead) &&
    lexer->lookahead != '\n'
  )
    return line_token(state, lexer, ATTR_TAIL);
  if (active && !boundary && state->row > state->divider_row) {
    int32_t c = lexer->lookahead;
    if (c == ':' && valid[COLON]) {
      advance(lexer);
      return finish(lexer, COLON);
    }
    if (c == ':' && valid[INVALID_FIELD_NAME])
      return emit(lexer, INVALID_FIELD_NAME);
    if (ascii_digit(c) || c == -1) {
      if (
        valid[CST_ROW] &&
        !(state->flags & IN_CST_ROW) &&
        (state->flags & LINE_ROW)
      )
        return coordinate_integer(state, lexer, CST_ROW);
      if (valid[INTEGER_START] && (state->flags & IN_CST_ROW))
        return coordinate_integer(state, lexer, INTEGER_START);
    }
    if (c == -1 && valid[DECODE]) {
      do {
        advance(lexer);
      } while (!lexer->eof(lexer) && lexer->lookahead == -1);
      return finish(lexer, DECODE);
    }
    if (c == 0x2022 && valid[ERROR_MARKER]) {
      advance(lexer);
      return finish(lexer, ERROR_MARKER);
    }
    if (
      (valid[QUOTE_START] || valid[PRINTED_QUOTE_START]) &&
      (c == '"' || c == '\'')
    )
      return quoted_symbol(state, lexer, valid[PRINTED_QUOTE_START]);
    if (valid[SOURCE_TEXT] && c == '`') return display_text(state, lexer);
    bool cst = (state->flags & CST) != 0;
    if (
      (valid[SPECIAL_WORD] || valid[MISSING_MARKER]) && word_character(c, cst)
    )
      return output_word(state, lexer, cst, valid[MISSING_MARKER]);
    if (valid[CST_TEXT] && !inline_space(c) && c != '\n') {
      do {
        advance(lexer);
      } while (
        !lexer->eof(lexer) &&
        !inline_space(lexer->lookahead) &&
        lexer->lookahead != '\n' &&
        lexer->lookahead != -1
      );
      return finish(lexer, CST_TEXT);
    }
    if (valid[OUTPUT_FRAGMENT] && c != '(' && !inline_space(c) && c != '\n') {
      advance(lexer);
      if (c != ')') {
        while (
          !lexer->eof(lexer) &&
          !inline_space(lexer->lookahead) &&
          lexer->lookahead != '\n' &&
          lexer->lookahead != '(' &&
          lexer->lookahead != ')' &&
          lexer->lookahead != -1
        )
          advance(lexer);
      }
      return finish(lexer, OUTPUT_FRAGMENT);
    }
  }
  if (lexer->lookahead == '\r') {
    /* A missing token at CRLF belongs before both bytes. */
    advance(lexer);
    if (lexer->lookahead != '\n') return valid[LAYOUT] && finish(lexer, LAYOUT);
  }
  if (active && missing_part(state, lexer, valid, boundary)) return true;
  if (valid[LINE_END] && end_of_line(lexer)) return emit(lexer, LINE_END);
  if (valid[LAYOUT] && !lexer->eof(lexer)) {
    if (lexer->lookahead == '\n') {
      advance(lexer);
      ++state->row;
      lexer->mark_end(lexer);
      while (inline_space(lexer->lookahead)) advance(lexer);
      state->flags &= ~(uint32_t)LINE_HEAD;
      if (lexer->lookahead == ';') state->flags |= LINE_COMMENT;
      else if (ascii_digit(lexer->lookahead) || lexer->lookahead == -1)
        state->flags |= LINE_ROW;
      return emit(lexer, LAYOUT);
    }
    if (inline_space(lexer->lookahead)) {
      do {
        advance(lexer);
      } while (inline_space(lexer->lookahead) && lexer->lookahead != '\r');
      return finish(lexer, LAYOUT);
    }
  }
  return false;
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
  if (lexer->result_symbol != LAYOUT) next.flags &= ~(uint32_t)LINE_HEAD;
  *(State *)payload = next;
  return true;
}
