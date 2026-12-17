package cloudsql

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"cloud.google.com/go/cloudsqlconn"
	"golang.org/x/oauth2"
)

func TestValidInstance(t *testing.T) {
	for s, want := range map[string]bool{
		"my-project:asia-southeast2:db-1":       true,
		"example.com:my-project:us-east1:main":  true,
		"my-project:asia-southeast2":            false,
		"":                                      false,
		"My-Project:region:db":                  false,
		"my-project:region:db:extra:more":       false,
		"my project:region:db":                  false,
		"10.0.0.5":                              false,
		"my-project:asia-southeast2:db-1\nmore": false,
	} {
		if got := ValidInstance(s); got != want {
			t.Errorf("ValidInstance(%q) = %v, want %v", s, got, want)
		}
	}
}

func TestCheck(t *testing.T) {
	ok := Config{Instance: "p:r:i"}
	if err := Check(ok); err != nil {
		t.Fatalf("Check(%+v) = %v", ok, err)
	}
	for _, ip := range IPTypes {
		if err := Check(Config{Instance: "p:r:i", IPType: ip}); err != nil {
			t.Errorf("Check(IPType %q) = %v", ip, err)
		}
	}
	for _, c := range []Config{{Instance: "nope"}, {Instance: "p:r:i", IPType: "carrier-pigeon"}} {
		if err := Check(c); !errors.Is(err, ErrConfig) {
			t.Errorf("Check(%+v) = %v, want ErrConfig", c, err)
		}
	}
}

func TestOptions(t *testing.T) {
	base := len(options(Config{}, nil))
	all := options(Config{CredentialsFile: "k.json", IAMAuth: true}, func(context.Context, string, string) (net.Conn, error) { return nil, nil })
	if len(all) != base+3 {
		t.Fatalf("options with key file, IAM and dial = %d, want %d", len(all), base+3)
	}
}

func TestExplain(t *testing.T) {
	cases := map[string]string{
		"credentials: could not find default credentials. See …": "gcloud auth application-default login",
		`instance does not have IP of type "PRIVATE"`:            "pick another IP type",
		"boom": "Cloud SQL: boom",
	}
	for in, want := range cases {
		base := errors.New(in)
		got := Explain(base)
		if !strings.Contains(got.Error(), want) || !errors.Is(got, base) {
			t.Errorf("Explain(%q) = %v, want it to mention %q and wrap the cause", in, got, want)
		}
	}
}

func TestOpenRejectsBadConfig(t *testing.T) {
	if _, err := Open(context.Background(), Config{Instance: "x"}, nil); !errors.Is(err, ErrConfig) {
		t.Fatalf("Open = %v, want ErrConfig", err)
	}
}

func TestOpenMissingCredentialsFile(t *testing.T) {
	_, err := Open(context.Background(), Config{Instance: "p:r:i", CredentialsFile: filepath.Join(t.TempDir(), "missing.json")}, nil)
	if err == nil || !strings.HasPrefix(err.Error(), "Cloud SQL: ") {
		t.Fatalf("Open = %v, want a Cloud SQL error", err)
	}
}

// fakeAdmin is a Cloud SQL Admin API serving connectSettings and
// generateEphemeralCert for one instance in region "r" with the given IPs
// (type → address), signing client keys with its own CA.
type fakeAdmin struct {
	*httptest.Server
	caKey  *rsa.PrivateKey
	ca     *x509.Certificate
	caPEM  string
	mu     sync.Mutex
	tokens []string // access tokens sent with generateEphemeralCert
}

func newFakeAdmin(t *testing.T, ips map[string]string) *fakeAdmin {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "fake Cloud SQL CA"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(24 * time.Hour),
		IsCA:                  true,
		BasicConstraintsValid: true,
		KeyUsage:              x509.KeyUsageCertSign,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	ca, _ := x509.ParseCertificate(der)
	f := &fakeAdmin{caKey: key, ca: ca, caPEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))}
	f.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.HasSuffix(r.URL.Path, "/connectSettings"):
			var addrs []map[string]string
			for typ, ip := range ips {
				addrs = append(addrs, map[string]string{"type": typ, "ipAddress": ip})
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"region": "r", "backendType": "SECOND_GEN", "databaseVersion": "POSTGRES_16",
				"ipAddresses": addrs, "serverCaCert": map[string]string{"cert": f.caPEM},
			})
		case strings.HasSuffix(r.URL.Path, ":generateEphemeralCert"):
			var req struct {
				PublicKey   string `json:"public_key"`
				AccessToken string `json:"access_token"`
			}
			if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			f.mu.Lock()
			f.tokens = append(f.tokens, req.AccessToken)
			f.mu.Unlock()
			cert, err := f.sign(req.PublicKey)
			if err != nil {
				http.Error(w, err.Error(), http.StatusBadRequest)
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{"ephemeralCert": map[string]string{"cert": cert}})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(f.Close)
	return f
}

func (f *fakeAdmin) sign(pubPEM string) (string, error) {
	b, _ := pem.Decode([]byte(pubPEM))
	if b == nil {
		return "", errors.New("no PEM public key")
	}
	pub, err := x509.ParsePKIXPublicKey(b.Bytes)
	if err != nil {
		return "", err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "client"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, f.ca, pub, f.caKey)
	if err != nil {
		return "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})), nil
}

// options points the connector at the fake with a static token (used for
// the Admin API and, with iam, as the IAM login token).
func (f *fakeAdmin) options(iam bool) []cloudsqlconn.Option {
	ts := oauth2.StaticTokenSource(&oauth2.Token{AccessToken: "tok", Expiry: time.Now().Add(time.Hour)})
	auth := cloudsqlconn.WithTokenSource(ts)
	if iam {
		auth = cloudsqlconn.WithIAMAuthNTokenSources(ts, ts)
	}
	return []cloudsqlconn.Option{cloudsqlconn.WithAdminAPIEndpoint(f.URL + "/"), auth}
}

// recordDial records the addresses dialled and refuses them.
type recordDial struct {
	mu    sync.Mutex
	addrs []string
}

var errRefused = errors.New("refused by test")

func (r *recordDial) dial(_ context.Context, network, addr string) (net.Conn, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.addrs = append(r.addrs, network+" "+addr)
	return nil, errRefused
}

func TestDialUsesChosenIPThroughDialFunc(t *testing.T) {
	ips := map[string]string{"PRIMARY": "203.0.113.7", "PRIVATE": "10.20.0.3"}
	for _, tc := range []struct{ ipType, want string }{
		{"", "tcp 10.20.0.3:3307"},
		{PrivateIP, "tcp 10.20.0.3:3307"},
		{PublicIP, "tcp 203.0.113.7:3307"},
	} {
		t.Run(tc.ipType, func(t *testing.T) {
			f := newFakeAdmin(t, ips)
			var rec recordDial
			d, err := Open(context.Background(), Config{Instance: "proj:r:db", IPType: tc.ipType}, rec.dial, f.options(false)...)
			if err != nil {
				t.Fatalf("Open: %v", err)
			}
			defer d.Close()
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			// The driver's placeholder address is ignored.
			_, err = d.Dial(ctx, "tcp", "cloudsql:5432")
			if !errors.Is(err, errRefused) || !strings.HasPrefix(err.Error(), "Cloud SQL: ") {
				t.Fatalf("Dial = %v, want the dial func's error, prefixed", err)
			}
			if len(rec.addrs) != 1 || rec.addrs[0] != tc.want {
				t.Fatalf("dialled %v, want [%s]", rec.addrs, tc.want)
			}
		})
	}
}

func TestDialMissingIPType(t *testing.T) {
	f := newFakeAdmin(t, map[string]string{"PRIMARY": "203.0.113.7"})
	var rec recordDial
	d, err := Open(context.Background(), Config{Instance: "proj:r:db", IPType: PrivateIP}, rec.dial, f.options(false)...)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	_, err = d.Dial(ctx, "tcp", "x:1")
	if err == nil || !strings.Contains(err.Error(), "pick another IP type") {
		t.Fatalf("Dial = %v, want the IP type hint", err)
	}
	if len(rec.addrs) != 0 {
		t.Fatalf("dialled %v, want nothing", rec.addrs)
	}
}

func TestDialIAMAuthSendsToken(t *testing.T) {
	f := newFakeAdmin(t, map[string]string{"PRIVATE": "10.20.0.3"})
	var rec recordDial
	d, err := Open(context.Background(), Config{Instance: "proj:r:db", IAMAuth: true}, rec.dial, f.options(true)...)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	defer d.Close()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	if _, err := d.Dial(ctx, "tcp", "x:1"); !errors.Is(err, errRefused) {
		t.Fatalf("Dial = %v", err)
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.tokens) == 0 || f.tokens[0] != "tok" {
		t.Fatalf("ephemeral cert requests carried tokens %q, want the IAM login token", f.tokens)
	}
}

func TestOpenWithCredentialsFile(t *testing.T) {
	// A service account key file is read when the dialer is created.
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, _ := x509.MarshalPKCS8PrivateKey(key)
	sa, _ := json.Marshal(map[string]string{
		"type":           "service_account",
		"project_id":     "proj",
		"private_key_id": "k1",
		"private_key":    string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
		"client_email":   "lontar@proj.iam.gserviceaccount.com",
		"client_id":      "1",
		"token_uri":      "https://oauth2.googleapis.com/token",
	})
	path := filepath.Join(t.TempDir(), "key.json")
	if err := os.WriteFile(path, sa, 0o600); err != nil {
		t.Fatal(err)
	}
	d, err := Open(context.Background(), Config{Instance: "proj:r:db", CredentialsFile: path}, nil)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	if err := d.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
}
