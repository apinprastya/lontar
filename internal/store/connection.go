package store

import (
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"

	"lontar/internal/cloudsql"
	"lontar/internal/driver"
)

// Tag classifies a connection's environment. It drives the colour strip in
// the UI and, later, safe-mode defaults.
type Tag string

// Supported tags.
const (
	TagNone    Tag = "none"
	TagLocal   Tag = "local"
	TagDev     Tag = "dev"
	TagStaging Tag = "staging"
	TagProd    Tag = "prod"
)

// Tags lists the valid tags in display order.
var Tags = []Tag{TagNone, TagLocal, TagDev, TagStaging, TagProd}

// Valid reports whether t is a known tag.
func (t Tag) Valid() bool {
	for _, v := range Tags {
		if t == v {
			return true
		}
	}
	return false
}

// SafeMode guards a connection against accidental writes.
type SafeMode string

// Safe modes.
const (
	// SafeOff: no restrictions.
	SafeOff SafeMode = "off"
	// SafeConfirm: SQL editor runs that contain a write and every commit of
	// staged grid edits need an explicit confirmation in the UI.
	SafeConfirm SafeMode = "confirm"
	// SafeReadOnly: the session is opened read-only at the database level
	// (PostgreSQL default_transaction_read_only, MySQL/MariaDB
	// transaction_read_only / tx_read_only, SQLite mode=ro) and the app
	// refuses to apply grid edits.
	SafeReadOnly SafeMode = "readonly"
)

// SafeModes lists the valid modes in display order.
var SafeModes = []SafeMode{SafeOff, SafeConfirm, SafeReadOnly}

// Valid reports whether m is a known mode.
func (m SafeMode) Valid() bool {
	for _, v := range SafeModes {
		if m == v {
			return true
		}
	}
	return false
}

// AIAccess is what an AI assistant connected through Lontar's MCP server
// (`lontar mcp`) may do with a connection. It is "off" unless the user
// enables it for the connection; a missing value (connections saved before
// it existed) means off.
type AIAccess string

// AI access levels.
const (
	// AIOff: the connection is invisible to the MCP server.
	AIOff AIAccess = "off"
	// AIRead: schema introspection and read-only queries, on a pool that
	// the database itself keeps read-only.
	AIRead AIAccess = "read"
	// AIWrite: AIRead plus data changes (INSERT/UPDATE/DELETE/MERGE), each
	// approved by the user in the MCP client. A read-only safe mode or a
	// read-only SQLite file caps it at AIRead.
	AIWrite AIAccess = "write"
)

// AIAccessLevels lists the valid levels in display order.
var AIAccessLevels = []AIAccess{AIOff, AIRead, AIWrite}

// Valid reports whether a is a known level.
func (a AIAccess) Valid() bool { return slices.Contains(AIAccessLevels, a) }

// EffectiveAIAccess is the access the MCP server grants: AIAccess, capped
// at AIRead when the connection itself is read-only.
func (c Connection) EffectiveAIAccess() AIAccess {
	a := c.AIAccess
	if !a.Valid() {
		return AIOff
	}
	if a == AIWrite && (c.SafeMode == SafeReadOnly || (c.Kind.IsFileBased() && c.ReadOnly)) {
		return AIRead
	}
	return a
}

// SSH authentication methods (SSHConfig.AuthMethod).
const (
	SSHAuthPassword = "password"
	SSHAuthKey      = "key"
	SSHAuthAgent    = "agent"
)

// DefaultSSHPort is used when SSHConfig.Port is 0.
const DefaultSSHPort = 22

// MaxSSHJumps is the most jump hosts a connection may go through.
const MaxSSHJumps = 3

// SSHConfig describes an SSH tunnel to the database host. Secrets (the SSH
// password and the key passphrase) are kept in the SecretStore under
// SecretKey(id, SecretSSHPassword / SecretSSHPassphrase), never here.
type SSHConfig struct {
	Enabled bool   `json:"enabled"`
	Host    string `json:"host,omitempty"`
	Port    int    `json:"port,omitempty"`
	User    string `json:"user,omitempty"`
	// AuthMethod is "password", "key" or "agent".
	AuthMethod string `json:"authMethod,omitempty"`
	// KeyPath is the private key file for "key" ("~" is expanded).
	KeyPath string `json:"keyPath,omitempty"`
	// Jumps are jump hosts (at most MaxSSHJumps), in the order they are
	// dialled: Jumps[0] from this machine, and the last one reaches Host,
	// which reaches the database. Empty for a direct SSH connection.
	Jumps []SSHHop `json:"jumps,omitempty"`
}

// SSHHop is one jump host. Its secrets are kept in the SecretStore under
// SecretKey(connection id, JumpSecretPurpose(hop.ID, ...)), so they stay
// with the hop when hops are reordered.
type SSHHop struct {
	// ID identifies the hop (and its secrets) within the connection. It is
	// assigned by Store: an ID the saved connection does not have is
	// replaced by a new one.
	ID   string `json:"id,omitempty"`
	Host string `json:"host,omitempty"`
	Port int    `json:"port,omitempty"`
	User string `json:"user,omitempty"`
	// AuthMethod is "password", "key" or "agent".
	AuthMethod string `json:"authMethod,omitempty"`
	// KeyPath is the private key file for "key" ("~" is expanded).
	KeyPath string `json:"keyPath,omitempty"`
	// HasPassword and HasPassphrase report saved secrets for this hop
	// (maintained by Store, like Connection.HasSSHPassword).
	HasPassword   bool `json:"hasPassword"`
	HasPassphrase bool `json:"hasPassphrase"`
}

// SSL modes (SSLConfig.Mode). See driver.TLSDisable etc. for their meaning.
const (
	SSLDisable    = driver.TLSDisable
	SSLPreferred  = driver.TLSPreferred // MySQL/MariaDB only
	SSLRequire    = driver.TLSRequire
	SSLVerifyCA   = driver.TLSVerifyCA
	SSLVerifyFull = driver.TLSVerifyFull
)

// SSLConfig describes TLS settings. An empty Mode leaves TLS to the
// driver options (sslmode / tls) and defaults, as before M6; a set Mode
// wins over those options.
type SSLConfig struct {
	Mode     string `json:"mode,omitempty"`
	CAFile   string `json:"caFile,omitempty"`
	CertFile string `json:"certFile,omitempty"`
	KeyFile  string `json:"keyFile,omitempty"`
}

// Cloud SQL IP types (CloudSQLConfig.IPType).
const (
	CloudSQLPrivateIP = cloudsql.PrivateIP
	CloudSQLPublicIP  = cloudsql.PublicIP
	CloudSQLPSC       = cloudsql.PSC
)

// CloudSQLHost is the placeholder host given to the driver for a Cloud SQL
// connection: the Cloud SQL connector dials the instance and ignores the
// address.
const CloudSQLHost = "cloudsql"

// CloudSQLConfig connects to a Google Cloud SQL instance through the Cloud
// SQL Go Connector instead of a host and port. The connector encrypts the
// connection itself, so the SSL settings do not apply. With SSH enabled,
// the connector's connections go through the tunnel (for a private IP
// reached through a bastion in the VPC).
type CloudSQLConfig struct {
	Enabled bool `json:"enabled"`
	// Instance is the instance connection name (project:region:instance).
	Instance string `json:"instance,omitempty"`
	// IPType is "private" (default), "public" or "psc".
	IPType string `json:"ipType,omitempty"`
	// IAMAuth logs in with the Google identity (automatic IAM database
	// authentication); the database password is not used.
	IAMAuth bool `json:"iamAuth,omitempty"`
	// CredentialsFile is a service account key file (JSON, "~" is
	// expanded); empty uses Application Default Credentials.
	CredentialsFile string `json:"credentialsFile,omitempty"`
}

// Connection is a saved connection. It never contains a password;
// HasPassword reports whether one is kept in the SecretStore.
type Connection struct {
	ID       string      `json:"id"`
	Name     string      `json:"name"`
	Kind     driver.Kind `json:"kind"`
	Host     string      `json:"host,omitempty"`
	Port     int         `json:"port,omitempty"`
	User     string      `json:"user,omitempty"`
	Database string      `json:"database,omitempty"`

	// SQLite.
	FilePath        string `json:"filePath,omitempty"`
	ReadOnly        bool   `json:"readOnly,omitempty"`
	CreateIfMissing bool   `json:"createIfMissing,omitempty"`

	Options map[string]string `json:"options,omitempty"`
	Tag     Tag               `json:"tag"`
	Color   string            `json:"color,omitempty"`
	// SafeMode defaults to SafeOff (Normalize). The UI suggests
	// SafeConfirm for production-tagged connections.
	SafeMode SafeMode `json:"safeMode"`
	// AIAccess is what the MCP server may do with the connection
	// (defaults to AIOff, see Normalize and EffectiveAIAccess).
	AIAccess AIAccess `json:"aiAccess"`

	// Optional, added in later milestones; nil means "not configured".
	SSH *SSHConfig `json:"ssh,omitempty"`
	SSL *SSLConfig `json:"ssl,omitempty"`
	// CloudSQL, when enabled, replaces Host, Port and SSL (see
	// CloudSQLConfig).
	CloudSQL *CloudSQLConfig `json:"cloudSql,omitempty"`

	// HasPassword is maintained by Store (values passed to Save are
	// ignored). It lets the UI show "saved" without touching the keychain.
	HasPassword bool `json:"hasPassword"`
	// HasSSHPassword and HasSSHPassphrase report saved SSH secrets, like
	// HasPassword (maintained by Store; the secrets are never returned).
	HasSSHPassword   bool `json:"hasSshPassword"`
	HasSSHPassphrase bool `json:"hasSshPassphrase"`

	CreatedAt time.Time `json:"createdAt"`
	UpdatedAt time.Time `json:"updatedAt"`
}

// DriverConfig converts c into the driver package's configuration. For
// Cloud SQL the host is CloudSQLHost and TLS is off: the connector's
// dialer (set by the session manager) provides the encrypted connection.
func (c Connection) DriverConfig() driver.Config {
	if c.CloudSQLEnabled() {
		cfg := c.baseDriverConfig()
		cfg.Host, cfg.Port = CloudSQLHost, 0
		cfg.TLS = &driver.TLSConfig{Mode: driver.TLSDisable}
		return cfg
	}
	return c.baseDriverConfig()
}

func (c Connection) baseDriverConfig() driver.Config {
	return driver.Config{
		Kind:            c.Kind,
		Host:            c.Host,
		Port:            c.Port,
		User:            c.User,
		Database:        c.Database,
		FilePath:        c.FilePath,
		CreateIfMissing: c.CreateIfMissing,
		ReadOnly:        c.ReadOnly || c.SafeMode == SafeReadOnly,
		Options:         c.Options,
		TLS:             c.tls(),
	}
}

func (c Connection) tls() *driver.TLSConfig {
	if c.SSL == nil || c.SSL.Mode == "" || c.Kind.IsFileBased() {
		return nil
	}
	return &driver.TLSConfig{Mode: c.SSL.Mode, CAFile: c.SSL.CAFile, CertFile: c.SSL.CertFile, KeyFile: c.SSL.KeyFile}
}

// SSHEnabled reports whether the connection goes through an SSH tunnel.
func (c Connection) SSHEnabled() bool {
	return c.SSH != nil && c.SSH.Enabled && !c.Kind.IsFileBased()
}

// CloudSQLEnabled reports whether the connection goes through the Cloud
// SQL connector.
func (c Connection) CloudSQLEnabled() bool {
	return c.CloudSQL != nil && c.CloudSQL.Enabled && !c.Kind.IsFileBased()
}

// CloudSQLSettings returns the connector settings of c.
func (c Connection) CloudSQLSettings() cloudsql.Config {
	if c.CloudSQL == nil {
		return cloudsql.Config{}
	}
	return cloudsql.Config{
		Instance:        c.CloudSQL.Instance,
		IPType:          c.CloudSQL.IPType,
		IAMAuth:         c.CloudSQL.IAMAuth,
		CredentialsFile: c.CloudSQL.CredentialsFile,
	}
}

// ValidationError is returned for invalid connection settings. Its message
// is meant to be shown to the user as is.
type ValidationError struct {
	Field   string
	Message string
}

func (e *ValidationError) Error() string { return e.Message }

func invalid(field, format string, args ...any) error {
	return &ValidationError{Field: field, Message: fmt.Sprintf(format, args...)}
}

var colorRe = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)

// MaxNameLen bounds connection names.
const MaxNameLen = 200

// Normalize trims text fields, defaults the tag and clears fields that do
// not apply to the kind (e.g. host for SQLite).
func (c *Connection) Normalize() {
	c.Name = strings.TrimSpace(c.Name)
	c.Host = strings.TrimSpace(c.Host)
	c.User = strings.TrimSpace(c.User)
	c.Database = strings.TrimSpace(c.Database)
	c.FilePath = strings.TrimSpace(c.FilePath)
	c.Color = strings.TrimSpace(c.Color)
	if c.Tag == "" {
		c.Tag = TagNone
	}
	if c.SafeMode == "" {
		c.SafeMode = SafeOff
	}
	if c.AIAccess == "" {
		c.AIAccess = AIOff
	}
	if c.Kind.IsFileBased() {
		c.Host, c.Port, c.User, c.Database = "", 0, "", ""
		// No network: SSH, SSL and Cloud SQL do not apply.
		c.SSH, c.SSL, c.CloudSQL = nil, nil, nil
	} else {
		c.FilePath, c.ReadOnly, c.CreateIfMissing = "", false, false
	}
	if len(c.Options) == 0 {
		c.Options = nil
	}
	if c.SSH != nil {
		c.SSH.Host = strings.TrimSpace(c.SSH.Host)
		c.SSH.User = strings.TrimSpace(c.SSH.User)
		c.SSH.KeyPath = strings.TrimSpace(c.SSH.KeyPath)
		if c.SSH.AuthMethod == "" {
			c.SSH.AuthMethod = SSHAuthPassword
		}
		if c.SSH.Port == 0 {
			c.SSH.Port = DefaultSSHPort
		}
		for i := range c.SSH.Jumps {
			h := &c.SSH.Jumps[i]
			h.ID = strings.TrimSpace(h.ID)
			h.Host = strings.TrimSpace(h.Host)
			h.User = strings.TrimSpace(h.User)
			h.KeyPath = strings.TrimSpace(h.KeyPath)
			if h.AuthMethod == "" {
				h.AuthMethod = SSHAuthPassword
			}
			if h.Port == 0 {
				h.Port = DefaultSSHPort
			}
		}
		if len(c.SSH.Jumps) == 0 {
			c.SSH.Jumps = nil
		}
		if !c.SSH.Enabled && c.SSH.Host == "" && c.SSH.User == "" && c.SSH.KeyPath == "" && len(c.SSH.Jumps) == 0 {
			c.SSH = nil
		}
	}
	if c.CloudSQL != nil {
		cs := c.CloudSQL
		cs.Instance = strings.TrimSpace(cs.Instance)
		cs.CredentialsFile = strings.TrimSpace(cs.CredentialsFile)
		if cs.IPType == "" {
			cs.IPType = CloudSQLPrivateIP
		}
		if !cs.Enabled && cs.Instance == "" && !cs.IAMAuth && cs.CredentialsFile == "" {
			c.CloudSQL = nil
		}
	}
	if c.SSL != nil {
		c.SSL.Mode = strings.TrimSpace(c.SSL.Mode)
		c.SSL.CAFile = strings.TrimSpace(c.SSL.CAFile)
		c.SSL.CertFile = strings.TrimSpace(c.SSL.CertFile)
		c.SSL.KeyFile = strings.TrimSpace(c.SSL.KeyFile)
		if *c.SSL == (SSLConfig{}) {
			c.SSL = nil
		}
	}
}

// Validate checks c (after Normalize) and returns a *ValidationError.
func (c *Connection) Validate() error {
	switch {
	case c.Name == "":
		return invalid("name", "name is required")
	case len(c.Name) > MaxNameLen:
		return invalid("name", "name must be at most %d characters", MaxNameLen)
	case !c.Kind.Valid():
		return invalid("kind", "unsupported database type %q", c.Kind)
	case !c.Tag.Valid():
		return invalid("tag", "unknown tag %q", c.Tag)
	case !c.SafeMode.Valid():
		return invalid("safeMode", "unknown safe mode %q", c.SafeMode)
	case !c.AIAccess.Valid():
		return invalid("aiAccess", "unknown AI access level %q", c.AIAccess)
	case c.Color != "" && !colorRe.MatchString(c.Color):
		return invalid("color", "colour must look like #rrggbb")
	}
	if c.Kind.IsFileBased() {
		if c.FilePath == "" {
			return invalid("filePath", "database file is required")
		}
	} else {
		if c.Host == "" && !c.CloudSQLEnabled() {
			return invalid("host", "host is required")
		}
		if c.Port < 0 || c.Port > 65535 {
			return invalid("port", "port must be between 1 and 65535")
		}
	}
	for k := range c.Options {
		if strings.TrimSpace(k) == "" {
			return invalid("options", "option names must not be empty")
		}
	}
	if err := c.validateSSH(); err != nil {
		return err
	}
	if err := c.validateCloudSQL(); err != nil {
		return err
	}
	return c.validateSSL()
}

func (c *Connection) validateCloudSQL() error {
	s := c.CloudSQL
	if s == nil {
		return nil
	}
	if !slices.Contains(cloudsql.IPTypes, s.IPType) {
		return invalid("cloudSql.ipType", "unknown Cloud SQL IP type %q", s.IPType)
	}
	if !s.Enabled {
		return nil
	}
	switch {
	case s.Instance == "":
		return invalid("cloudSql.instance", "instance connection name is required")
	case !cloudsql.ValidInstance(s.Instance):
		return invalid("cloudSql.instance", "instance connection name must look like project:region:instance")
	}
	return nil
}

func (c *Connection) validateSSH() error {
	s := c.SSH
	if s == nil {
		return nil
	}
	switch s.AuthMethod {
	case SSHAuthPassword, SSHAuthKey, SSHAuthAgent:
	default:
		return invalid("ssh.authMethod", "unknown SSH authentication method %q", s.AuthMethod)
	}
	if s.Port < 1 || s.Port > 65535 {
		return invalid("ssh.port", "SSH port must be between 1 and 65535")
	}
	if len(s.Jumps) > MaxSSHJumps {
		return invalid("ssh.jumps", "at most %d jump hosts are supported", MaxSSHJumps)
	}
	for i, h := range s.Jumps {
		if err := validateHop(i, h, s.Enabled); err != nil {
			return err
		}
	}
	if !s.Enabled {
		return nil
	}
	switch {
	case s.Host == "":
		return invalid("ssh.host", "SSH host is required")
	case s.User == "":
		return invalid("ssh.user", "SSH user is required")
	case s.AuthMethod == SSHAuthKey && s.KeyPath == "":
		return invalid("ssh.keyPath", "SSH private key file is required")
	}
	return nil
}

// validateHop checks jump host i (0-based); like the SSH host, a disabled
// tunnel keeps incomplete hops.
func validateHop(i int, h SSHHop, enabled bool) error {
	field := func(name string) string { return fmt.Sprintf("ssh.jumps.%d.%s", i, name) }
	n := i + 1
	switch h.AuthMethod {
	case SSHAuthPassword, SSHAuthKey, SSHAuthAgent:
	default:
		return invalid(field("authMethod"), "jump host %d: unknown SSH authentication method %q", n, h.AuthMethod)
	}
	if h.Port < 1 || h.Port > 65535 {
		return invalid(field("port"), "jump host %d: SSH port must be between 1 and 65535", n)
	}
	if !enabled {
		return nil
	}
	switch {
	case h.Host == "":
		return invalid(field("host"), "jump host %d: host is required", n)
	case h.User == "":
		return invalid(field("user"), "jump host %d: user is required", n)
	case h.AuthMethod == SSHAuthKey && h.KeyPath == "":
		return invalid(field("keyPath"), "jump host %d: private key file is required", n)
	}
	return nil
}

func (c *Connection) validateSSL() error {
	s := c.SSL
	if s == nil {
		return nil
	}
	if s.Mode != "" && !slices.Contains(driver.TLSModes(c.Kind), s.Mode) {
		return invalid("ssl.mode", "SSL mode %q is not supported for %s", s.Mode, c.Kind)
	}
	if (s.CertFile == "") != (s.KeyFile == "") {
		return invalid("ssl.certFile", "a client certificate needs both the certificate and the key file")
	}
	return nil
}

// clone returns a deep copy of c.
func (c Connection) clone() Connection {
	if c.Options != nil {
		opts := make(map[string]string, len(c.Options))
		for k, v := range c.Options {
			opts[k] = v
		}
		c.Options = opts
	}
	if c.SSH != nil {
		s := *c.SSH
		if s.Jumps != nil {
			s.Jumps = append([]SSHHop(nil), s.Jumps...)
		}
		c.SSH = &s
	}
	if c.SSL != nil {
		s := *c.SSL
		c.SSL = &s
	}
	if c.CloudSQL != nil {
		s := *c.CloudSQL
		c.CloudSQL = &s
	}
	return c
}
