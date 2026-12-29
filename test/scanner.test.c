#include <assert.h>
#include <stdio.h>
#include <string.h>

#include "../src/tree_sitter/parser.h"

typedef struct {
  TSLexer lexer;
  const char *text;
  size_t pos, marked;
} Input;

static bool mock_eof(const TSLexer *lexer) {
  return ((const Input *)lexer)->text[((const Input *)lexer)->pos] == '\0';
}

static void mock_advance(TSLexer *lexer, bool skip) {
  Input *input = (Input *)lexer;
  (void)skip;
  assert(!mock_eof(lexer));
  lexer->lookahead = (unsigned char)input->text[++input->pos];
}

static void mock_mark_end(TSLexer *lexer) {
  Input *input = (Input *)lexer;
  input->marked = input->pos;
}

#ifdef TREE_SITTER_REUSE_ALLOCATOR
#include <stdlib.h>
void *(*ts_current_calloc)(size_t, size_t) = calloc;
void *(*ts_current_realloc)(void *, size_t) = realloc;
void (*ts_current_free)(void *) = free;
#endif

#include "../src/scanner.c"

static void expect(void *scanner, Input *input, enum Token token) {
  bool valid[TOKEN_COUNT] = {false};
  valid[token] = true;
  input->marked = SIZE_MAX;
  assert(
    tree_sitter_corpus_external_scanner_scan(scanner, &input->lexer, valid)
  );
  assert(input->lexer.result_symbol == token);
  if (input->marked != SIZE_MAX) input->pos = input->marked;
  input->lexer.lookahead = (unsigned char)input->text[input->pos];
}

static void initial_state_round_trips_as_zero_bytes(void) {
  State state = {0};
  char saved[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  unsigned bytes = tree_sitter_corpus_external_scanner_serialize(&state, saved);
  assert(bytes == 0);

  state.raw_left = 1;
  assert(tree_sitter_corpus_external_scanner_serialize(&state, saved) > 0);
  tree_sitter_corpus_external_scanner_deserialize(&state, NULL, bytes);
  assert(state.raw_left == 0);
}

static void restored_state_selects_the_same_divider_with_a_long_suffix(void) {
  char suffix[TREE_SITTER_SERIALIZATION_BUFFER_SIZE * 2 + 1];
  memset(suffix, 'X', sizeof(suffix) - 1);
  suffix[sizeof(suffix) - 1] = '\0';
  char source[3 * sizeof(suffix) + 64];
  int length = snprintf(
    source,
    sizeof(source),
    "===%s\nName\n===%s\na\n---\nb\n----%s\n(r)",
    suffix,
    suffix,
    suffix
  );
  assert(length > 0 && (size_t)length < sizeof(source));

  Input input = {
    .lexer =
      {.advance = mock_advance,
        .mark_end = mock_mark_end,
        .eof = mock_eof,
        .lookahead = '='},
    .text = source
  };
  void *scanner = tree_sitter_corpus_external_scanner_create();
  assert(scanner);
  expect(scanner, &input, START);
  expect(scanner, &input, OPEN);
  expect(scanner, &input, SPELLING);
  expect(scanner, &input, LAYOUT);
  expect(scanner, &input, TEST_NAME_START);
  expect(scanner, &input, SPELLING);
  expect(scanner, &input, LAYOUT);
  expect(scanner, &input, CLOSE);
  expect(scanner, &input, SPELLING);
  expect(scanner, &input, LAYOUT);

  char saved[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  unsigned bytes =
    tree_sitter_corpus_external_scanner_serialize(scanner, saved);
  assert(bytes > 0 && bytes <= sizeof(saved));
  Input restored_input = input;
  void *restored = tree_sitter_corpus_external_scanner_create();
  assert(restored);
  tree_sitter_corpus_external_scanner_deserialize(restored, saved, bytes);
  expect(scanner, &input, INPUT);
  expect(restored, &restored_input, INPUT);
  assert(input.pos == restored_input.pos);
  assert(strcmp(source + input.pos + 1 + 4 + strlen(suffix), "\n(r)") == 0);
  expect(restored, &restored_input, LAYOUT);
  expect(restored, &restored_input, DIVIDER);
  expect(restored, &restored_input, SPELLING);
  assert(strcmp(source + restored_input.pos, "\n(r)") == 0);
  tree_sitter_corpus_external_scanner_destroy(scanner);
  tree_sitter_corpus_external_scanner_destroy(restored);
}

static void restored_comment_preserves_text_after_the_marker(void) {
  Input input = {
    .lexer =
      {.advance = mock_advance,
        .mark_end = mock_mark_end,
        .eof = mock_eof,
        .lookahead = ';'},
    .text = "; ; text\r\n(n)"
  };
  State state =
    {.flags = LINE_HEAD, .row = 1, .next_row = NONE, .first_pending_row = NONE};
  expect(&state, &input, COMMENT);
  assert(input.pos == 1);
  char saved[TREE_SITTER_SERIALIZATION_BUFFER_SIZE];
  unsigned bytes = tree_sitter_corpus_external_scanner_serialize(&state, saved);
  State restored;
  tree_sitter_corpus_external_scanner_deserialize(&restored, saved, bytes);
  expect(&restored, &input, SPELLING);
  assert(strcmp(input.text + input.pos, "\r\n(n)") == 0);
}

int main(void) {
  initial_state_round_trips_as_zero_bytes();
  restored_state_selects_the_same_divider_with_a_long_suffix();
  restored_comment_preserves_text_after_the_marker();
  return 0;
}
