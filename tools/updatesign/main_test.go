package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRoundTrip(t *testing.T) {
	var out bytes.Buffer
	if err := run([]string{"keygen"}, nil, &out, rand.Reader); err != nil {
		t.Fatal(err)
	}
	lines := strings.Split(strings.TrimSpace(out.String()), "\n")
	if len(lines) != 4 {
		t.Fatalf("keygen output: %q", out.String())
	}
	pub, priv := lines[1], lines[3]

	dir := t.TempDir()
	sums := filepath.Join(dir, "SHA256SUMS")
	_ = os.WriteFile(sums, []byte("abc  file\n"), 0o644)
	env := func(k string) string {
		if k == "UPDATE_SIGNING_KEY" {
			return priv
		}
		return ""
	}
	// pubkey derives the keygen public key from the private key.
	out.Reset()
	if err := run([]string{"pubkey"}, env, &out, nil); err != nil || out.String() != pub+"\n" {
		t.Fatalf("pubkey = %q, %v; want %q", out.String(), err, pub)
	}
	out.Reset()
	if err := run([]string{"sign", sums}, env, &out, nil); err != nil {
		t.Fatal(err)
	}
	sig := filepath.Join(dir, "SHA256SUMS.sig")
	_ = os.WriteFile(sig, out.Bytes(), 0o644)

	out.Reset()
	if err := run([]string{"verify", pub, sums, sig}, nil, &out, nil); err != nil || out.String() != "OK\n" {
		t.Fatalf("verify: %v %q", err, out.String())
	}
	_ = os.WriteFile(sums, []byte("tampered\n"), 0o644)
	if err := run([]string{"verify", pub, sums, sig}, nil, &out, nil); err == nil {
		t.Fatal("tampered file verified")
	}
}

func TestErrors(t *testing.T) {
	dir := t.TempDir()
	f := filepath.Join(dir, "f")
	_ = os.WriteFile(f, []byte("x"), 0o644)
	noEnv := func(string) string { return "" }
	var out bytes.Buffer
	cases := [][]string{
		nil, {"bogus"}, {"keygen", "x"}, {"sign"}, {"sign", f}, {"verify", "a"},
		{"verify", "bad", f, f}, {"verify", strings.Repeat("A", 43) + "=", filepath.Join(dir, "missing"), f},
		{"verify", strings.Repeat("A", 43) + "=", f, filepath.Join(dir, "missing")},
		{"verify", strings.Repeat("A", 43) + "=", f, f},
		{"pubkey"}, {"pubkey", "x"},
	}
	for _, c := range cases {
		if err := run(c, noEnv, &out, rand.Reader); err == nil {
			t.Errorf("run(%q) succeeded", c)
		}
	}
	// A valid key: seed of zeros with its matching public half.
	seed := make([]byte, ed25519.SeedSize)
	good := base64.StdEncoding.EncodeToString(ed25519.NewKeyFromSeed(seed))
	key := func(string) string { return good }
	if err := run([]string{"sign", filepath.Join(dir, "missing")}, key, &out, nil); err == nil {
		t.Fatal("missing file signed")
	}
	// A key whose public half does not belong to its seed is refused.
	bad := func(string) string { return strings.Repeat("A", 86) + "==" }
	for _, c := range [][]string{{"pubkey"}, {"sign", f}} {
		if err := run(c, bad, &out, nil); err == nil || !strings.Contains(err.Error(), "does not match its seed") {
			t.Errorf("run(%q) with a damaged key = %v", c, err)
		}
	}
	if err := run([]string{"keygen"}, nil, &out, failReader{}); err == nil {
		t.Fatal("keygen without randomness")
	}
}

type failReader struct{}

func (failReader) Read([]byte) (int, error) { return 0, errors.New("no entropy") }
