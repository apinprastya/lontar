package store

import (
	"errors"
	"testing"

	"lontar/internal/cloudsql"
	"lontar/internal/driver"
)

func cloudConn() Connection {
	return Connection{Name: "gcp", Kind: driver.Postgres, User: "app", Database: "shop",
		SSL:      &SSLConfig{Mode: SSLVerifyFull, CAFile: "ca.pem"},
		CloudSQL: &CloudSQLConfig{Enabled: true, Instance: " proj:asia-southeast2:db ", CredentialsFile: " ~/key.json "}}
}

func TestCloudSQLNormalizeAndValidate(t *testing.T) {
	c := cloudConn()
	c.Normalize()
	if c.CloudSQL.Instance != "proj:asia-southeast2:db" || c.CloudSQL.CredentialsFile != "~/key.json" || c.CloudSQL.IPType != CloudSQLPrivateIP {
		t.Fatalf("normalized = %+v", *c.CloudSQL)
	}
	// No host needed with Cloud SQL.
	if err := c.Validate(); err != nil {
		t.Fatalf("Validate: %v", err)
	}
	if !c.CloudSQLEnabled() {
		t.Fatal("CloudSQLEnabled = false")
	}
	got := c.CloudSQLSettings()
	if got.Instance != "proj:asia-southeast2:db" || got.IPType != "private" || got.CredentialsFile != "~/key.json" || got.IAMAuth {
		t.Fatalf("CloudSQLSettings = %+v", got)
	}
}

func TestCloudSQLValidationErrors(t *testing.T) {
	cases := []struct {
		field string
		edit  func(*Connection)
	}{
		{"cloudSql.instance", func(c *Connection) { c.CloudSQL.Instance = "" }},
		{"cloudSql.instance", func(c *Connection) { c.CloudSQL.Instance = "10.0.0.3" }},
		{"cloudSql.ipType", func(c *Connection) { c.CloudSQL.IPType = "carrier" }},
		{"cloudSql.ipType", func(c *Connection) { c.CloudSQL.Enabled = false; c.Host = "h"; c.CloudSQL.IPType = "carrier" }},
		// Disabled: the host is required again.
		{"host", func(c *Connection) { c.CloudSQL.Enabled = false }},
	}
	for _, tc := range cases {
		c := cloudConn()
		c.Normalize()
		tc.edit(&c)
		var ve *ValidationError
		if err := c.Validate(); !errors.As(err, &ve) || ve.Field != tc.field {
			t.Errorf("%s: Validate = %v", tc.field, err)
		}
	}
	// A disabled, incomplete Cloud SQL block is kept but not checked.
	c := cloudConn()
	c.Host, c.CloudSQL.Enabled, c.CloudSQL.Instance = "h", false, "half"
	c.Normalize()
	if err := c.Validate(); err != nil || c.CloudSQL == nil || c.CloudSQLEnabled() {
		t.Fatalf("disabled: err %v, cloudSql %+v", err, c.CloudSQL)
	}
}

func TestCloudSQLNormalizeDropsEmptyAndFileBased(t *testing.T) {
	c := Connection{Name: "p", Kind: driver.Postgres, Host: "h", CloudSQL: &CloudSQLConfig{Instance: "  "}}
	c.Normalize()
	if c.CloudSQL != nil {
		t.Fatalf("empty block kept: %+v", c.CloudSQL)
	}
	l := Connection{Name: "l", Kind: driver.SQLite, FilePath: "/x.db", CloudSQL: &CloudSQLConfig{Enabled: true, Instance: "p:r:i"}}
	if l.CloudSQLEnabled() {
		t.Fatal("SQLite cannot use Cloud SQL")
	}
	l.Normalize()
	if l.CloudSQL != nil {
		t.Fatal("SQLite kept Cloud SQL settings")
	}
	if (Connection{}).CloudSQLSettings() != (cloudsql.Config{}) {
		t.Fatal("settings of a connection without Cloud SQL are not empty")
	}
}

func TestCloudSQLDriverConfig(t *testing.T) {
	c := cloudConn()
	c.Host, c.Port = "ignored", 6543
	c.Normalize()
	cfg := c.DriverConfig()
	if cfg.Host != CloudSQLHost || cfg.Port != 0 {
		t.Fatalf("host %q port %d, want the placeholder", cfg.Host, cfg.Port)
	}
	// The connector encrypts; the SSL tab's settings are not used.
	if cfg.TLS == nil || cfg.TLS.Mode != driver.TLSDisable || cfg.TLS.CAFile != "" {
		t.Fatalf("TLS = %+v, want disable", cfg.TLS)
	}
	if cfg.User != "app" || cfg.Database != "shop" {
		t.Fatalf("cfg = %+v", cfg)
	}
	c.CloudSQL.Enabled = false
	if cfg := c.DriverConfig(); cfg.Host != "ignored" || cfg.TLS.Mode != SSLVerifyFull {
		t.Fatalf("disabled: %+v", cfg)
	}
}

func TestCloudSQLSavedAndCloned(t *testing.T) {
	s, _ := newTestStore(t)
	saved, err := s.Save(cloudConn(), nil)
	if err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := s.Get(saved.ID)
	if err != nil {
		t.Fatal(err)
	}
	if got.CloudSQL == nil || got.CloudSQL.Instance != "proj:asia-southeast2:db" || !got.CloudSQL.Enabled {
		t.Fatalf("loaded %+v", got.CloudSQL)
	}
	cl := got.clone()
	cl.CloudSQL.Instance = "changed"
	if got.CloudSQL.Instance == "changed" {
		t.Fatal("clone shares the Cloud SQL settings")
	}
}
