package tree_sitter_corpus_test

import (
	"testing"

	grammar "github.com/konomanoasa/tree-sitter-corpus/bindings/go"
	sitter "github.com/tree-sitter/go-tree-sitter"
)

func TestParsesCorpusTestCase(t *testing.T) {
	source := []byte("===\nWords\n===\nx\n---\n(word)")
	language := sitter.NewLanguage(grammar.Language())
	parser := sitter.NewParser()
	defer parser.Close()
	if err := parser.SetLanguage(language); err != nil {
		t.Fatal(err)
	}
	tree := parser.Parse(source, nil)
	if tree == nil {
		t.Fatal("parser returned no tree")
	}
	defer tree.Close()
	root := tree.RootNode()
	if root.Kind() != "corpus" || root.HasError() || root.Utf8Text(source) != string(source) {
		t.Fatalf("expected a complete corpus, got %s", root.ToSexp())
	}
}
