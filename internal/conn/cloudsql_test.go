package conn

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"lontar/internal/cloudsql"
	"lontar/internal/driver"
	"lontar/internal/driver/sqlite"
	"lontar/internal/sshtunnel"
	"lontar/internal/store"
)

// pwRecorder is a fake server driver that records the configs and
// passwords it opens with.
type pwRecorder struct {
	fakeServerOpen
	mu   *sync.Mutex
	cfgs *[]driver.Config
	pws  *[]string
}

func (d pwRecorder) Open(ctx context.Context, cfg driver.Config, pw string) (*sql.DB, error) {
	d.mu.Lock()
	*d.cfgs = append(*d.cfgs, cfg)
	*d.pws = append(*d.pws, pw)
	d.mu.Unlock()
	return d.fakeServerOpen.Open(ctx, cfg, pw)
}

// fakeCloud is a Cloud SQL connector recording what it dials.
type fakeCloud struct {
	fakeTunnel
	cfg  cloudsql.Config
	dial driver.DialFunc
	// dialled counts Dial calls.
	dialled int
}

func (f *fakeCloud) Dial(ctx context.Context, network, addr string) (net.Conn, error) {
	f.mu.Lock()
	f.dialled++
	f.mu.Unlock()
	if f.dial != nil {
		return f.dial(ctx, network, addr)
	}
	return nil, errors.New("fake cloud")
}

type cloudEnv struct {
	m      *Manager
	src    *fakeSource
	mu     sync.Mutex
	cfgs   []driver.Config
	pws    []string
	clouds []*fakeCloud
	sshs   []*fakeTunnel
}

func (e *cloudEnv) lastCfg() (driver.Config, string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.cfgs[len(e.cfgs)-1], e.pws[len(e.pws)-1]
}

func newCloudEnv(t *testing.T, c store.Connection) *cloudEnv {
	t.Helper()
	e := &cloudEnv{}
	path := filepath.Join(t.TempDir(), "x.db")
	reg := driver.NewRegistry(pwRecorder{fakeServerOpen{fakeServer: fakeServer{Driver: sqlite.New(), dbs: []string{"one", "two"}}, path: path, lite: sqlite.New()}, &e.mu, &e.cfgs, &e.pws})
	e.src = newFakeSource(c)
	e.src.passwords[c.ID] = "dbpw"
	e.m = NewManager(e.src, reg)
	// Close every session before TempDir's cleanup removes the database
	// file: Windows cannot delete a file that is still open.
	t.Cleanup(func() { _ = e.m.DisconnectAll() })
	e.m.HomeDir = func() (string, error) { return "/home/test", nil }
	e.m.Tunnels = func(context.Context, sshtunnel.Config) (Tunnel, error) {
		ft := &fakeTunnel{}
		e.sshs = append(e.sshs, ft)
		return ft, nil
	}
	e.m.CloudSQL = func(_ context.Context, cfg cloudsql.Config, dial driver.DialFunc) (Tunnel, error) {
		if cfg.Instance == "proj:r:broken" {
			return nil, errors.New("Cloud SQL: no credentials")
		}
		fc := &fakeCloud{cfg: cfg, dial: dial}
		e.clouds = append(e.clouds, fc)
		return fc, nil
	}
	return e
}

func cloudConnection() store.Connection {
	return store.Connection{ID: "g", Name: "gcp", Kind: driver.Postgres, User: "app", Database: "one",
		SSL:      &store.SSLConfig{Mode: store.SSLVerifyFull, CAFile: "ca.pem"},
		CloudSQL: &store.CloudSQLConfig{Enabled: true, Instance: "proj:r:db", CredentialsFile: "~/key.json"}}
}

func TestCloudSQLDirect(t *testing.T) {
	ctx := context.Background()
	e := newCloudEnv(t, cloudConnection())
	id, err := e.m.Connect(ctx, "g")
	if err != nil {
		t.Fatal(err)
	}
	s, _ := e.m.Get(id)
	if !s.CloudSQL || s.Tunneled || len(e.clouds) != 1 || len(e.sshs) != 0 {
		t.Fatalf("session cloud %v tunneled %v; %d connectors, %d tunnels", s.CloudSQL, s.Tunneled, len(e.clouds), len(e.sshs))
	}
	got := e.clouds[0].cfg
	want := cloudsql.Config{Instance: "proj:r:db", IPType: "private", CredentialsFile: filepath.Join("/home/test", "key.json")}
	if got != want {
		t.Fatalf("connector cfg = %+v, want %+v", got, want)
	}
	if e.clouds[0].dial != nil {
		t.Fatal("connector got a dial func without SSH")
	}
	cfg, pw := e.lastCfg()
	if cfg.Dial == nil || cfg.Host != store.CloudSQLHost || cfg.TLS == nil || cfg.TLS.Mode != driver.TLSDisable || pw != "dbpw" {
		t.Fatalf("driver cfg = %+v, password %q", cfg, pw)
	}
	// The driver's connections go to the connector.
	_, _ = cfg.Dial(ctx, "tcp", "cloudsql:5432")
	if e.clouds[0].dialled != 1 {
		t.Fatal("driver did not dial through the connector")
	}

	// UseDatabase reuses the connector.
	if _, err := e.m.UseDatabase(ctx, id, "two"); err != nil {
		t.Fatal(err)
	}
	if len(e.clouds) != 1 || e.clouds[0].closed != 0 {
		t.Fatalf("connectors %d, closed %d", len(e.clouds), e.clouds[0].closed)
	}
	if err := e.m.Disconnect(id); err != nil {
		t.Fatal(err)
	}
	if e.clouds[0].closed != 1 {
		t.Fatal("connector not closed on disconnect")
	}
}

func TestCloudSQLThroughSSH(t *testing.T) {
	ctx := context.Background()
	c := cloudConnection()
	c.SSH = &store.SSHConfig{Enabled: true, Host: "bastion", User: "me", AuthMethod: "agent"}
	e := newCloudEnv(t, c)
	id, err := e.m.Connect(ctx, "g")
	if err != nil {
		t.Fatal(err)
	}
	s, _ := e.m.Get(id)
	if !s.CloudSQL || !s.Tunneled || len(e.clouds) != 1 || len(e.sshs) != 1 {
		t.Fatalf("session cloud %v tunneled %v; %d connectors, %d tunnels", s.CloudSQL, s.Tunneled, len(e.clouds), len(e.sshs))
	}
	// The connector dials through the tunnel.
	if e.clouds[0].dial == nil {
		t.Fatal("connector has no dial func")
	}
	cfg, _ := e.lastCfg()
	if _, err := cfg.Dial(ctx, "tcp", "cloudsql:5432"); err == nil || err.Error() != "fake" {
		t.Fatalf("dial = %v, want the tunnel's error", err)
	}
	// Suspend and resume reopen both, keeping the flags.
	e.m.now = func() time.Time { return time.Now().Add(time.Hour) }
	if got := e.m.SuspendIdle(time.Minute, nil); len(got) != 1 {
		t.Fatalf("suspended %v", got)
	}
	if e.clouds[0].closed != 1 || e.sshs[0].closed != 1 {
		t.Fatalf("suspend closed connector %d, tunnel %d", e.clouds[0].closed, e.sshs[0].closed)
	}
	s, err = e.m.Get(id)
	if err != nil {
		t.Fatal(err)
	}
	if !s.CloudSQL || !s.Tunneled || len(e.clouds) != 2 || len(e.sshs) != 2 {
		t.Fatalf("resumed cloud %v tunneled %v; %d connectors, %d tunnels", s.CloudSQL, s.Tunneled, len(e.clouds), len(e.sshs))
	}
	if err := e.m.DisconnectAll(); err != nil {
		t.Fatal(err)
	}
	if e.clouds[1].closed != 1 || e.sshs[1].closed != 1 {
		t.Fatal("DisconnectAll left the connector or tunnel open")
	}
}

func TestCloudSQLIAMAuthSendsNoPassword(t *testing.T) {
	c := cloudConnection()
	c.CloudSQL.IAMAuth = true
	e := newCloudEnv(t, c)
	if _, err := e.m.Test(context.Background(), c, Secrets{Password: "secret"}); err != nil {
		t.Fatal(err)
	}
	if !e.clouds[0].cfg.IAMAuth {
		t.Fatal("IAM auth not passed to the connector")
	}
	if _, pw := e.lastCfg(); pw != "" {
		t.Fatalf("password %q sent with IAM auth", pw)
	}
	if e.clouds[0].closed != 1 {
		t.Fatal("Test left the connector open")
	}
}

func TestCloudSQLFailures(t *testing.T) {
	ctx := context.Background()

	// No opener.
	e := newCloudEnv(t, cloudConnection())
	e.m.CloudSQL = nil
	if _, err := e.m.Connect(ctx, "g"); !errors.Is(err, ErrNoCloudSQL) {
		t.Fatalf("err = %v, want ErrNoCloudSQL", err)
	}

	// No opener with SSH: the tunnel opened first is closed again.
	c := cloudConnection()
	c.SSH = &store.SSHConfig{Enabled: true, Host: "bastion", User: "me", AuthMethod: "agent"}
	e = newCloudEnv(t, c)
	e.m.CloudSQL = nil
	if _, err := e.m.Connect(ctx, "g"); !errors.Is(err, ErrNoCloudSQL) {
		t.Fatalf("err = %v", err)
	}
	if len(e.sshs) != 1 || e.sshs[0].closed != 1 {
		t.Fatal("tunnel left open")
	}

	// The connector fails: the tunnel is closed.
	c.CloudSQL.Instance = "proj:r:broken"
	e = newCloudEnv(t, c)
	if _, err := e.m.Connect(ctx, "g"); err == nil || !strings.Contains(err.Error(), "no credentials") {
		t.Fatalf("err = %v", err)
	}
	if e.sshs[0].closed != 1 {
		t.Fatal("tunnel left open after connector failure")
	}

	// The database open fails: connector and tunnel are closed.
	c = cloudConnection()
	c.SSH = &store.SSHConfig{Enabled: true, Host: "bastion", User: "me", AuthMethod: "agent"}
	c.Database = "bad"
	e = newCloudEnv(t, c)
	if _, err := e.m.Connect(ctx, "g"); err == nil || !strings.Contains(err.Error(), "open boom") {
		t.Fatalf("err = %v", err)
	}
	if e.clouds[0].closed != 1 || e.sshs[0].closed != 1 {
		t.Fatal("connector or tunnel left open after a failed open")
	}

	// A bad home directory for "~" in the key file.
	e = newCloudEnv(t, cloudConnection())
	e.m.HomeDir = func() (string, error) { return "", errors.New("no home") }
	if _, err := e.m.Connect(ctx, "g"); err == nil || !strings.Contains(err.Error(), "no home") {
		t.Fatalf("err = %v", err)
	}
}

func TestCloudSQLToggledWhileOpen(t *testing.T) {
	ctx := context.Background()
	e := newCloudEnv(t, cloudConnection())
	id, err := e.m.Connect(ctx, "g")
	if err != nil {
		t.Fatal(err)
	}
	c := cloudConnection()
	c.Host, c.CloudSQL.Enabled = "db.internal", false
	e.src.conns["g"] = c
	if _, err := e.m.UseDatabase(ctx, id, "two"); err == nil || !strings.Contains(err.Error(), "reconnect") {
		t.Fatalf("UseDatabase = %v, want a reconnect error", err)
	}
}

func TestCloudSQLDialersRejectsBadConfig(t *testing.T) {
	open := CloudSQLDialers()
	if _, err := open(context.Background(), cloudsql.Config{Instance: "nope"}, nil); !errors.Is(err, cloudsql.ErrConfig) {
		t.Fatalf("err = %v", err)
	}
}

func TestChainCloses(t *testing.T) {
	cloud, ssh := &fakeTunnel{}, &fakeTunnel{}
	c := chain{cloud: cloud, ssh: ssh}
	if err := c.Close(); err != nil || cloud.closed != 1 || ssh.closed != 1 {
		t.Fatalf("Close = %v, closed %d/%d", err, cloud.closed, ssh.closed)
	}
}
