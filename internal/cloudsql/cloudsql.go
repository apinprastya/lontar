// Package cloudsql connects to Google Cloud SQL instances with the Cloud
// SQL Go Connector (cloud.google.com/go/cloudsqlconn), the library behind
// the Cloud SQL Auth Proxy. The connector authenticates with Google
// credentials (Application Default Credentials, or a service account key
// file), fetches short-lived client certificates and opens a TLS
// connection to the instance's server-side proxy (port 3307 of the chosen
// IP). The database drivers then speak plain PostgreSQL or MySQL over that
// connection.
//
// The connector does not provide network reachability: a private IP must
// be reachable from this machine (VPN, Interconnect) or through a dial
// function such as an SSH tunnel's (Open's dial argument).
package cloudsql

import (
	"context"
	"errors"
	"fmt"
	"net"
	"regexp"
	"strings"

	"cloud.google.com/go/cloudsqlconn"
)

// IP types (Config.IPType).
const (
	PrivateIP = "private"
	PublicIP  = "public"
	PSC       = "psc"
)

// IPTypes lists the valid IP types in display order.
var IPTypes = []string{PrivateIP, PublicIP, PSC}

// ApplicationName is reported to Cloud SQL by the connector.
const ApplicationName = "lontar"

// ErrConfig is wrapped by errors about invalid Cloud SQL settings.
var ErrConfig = errors.New("invalid Cloud SQL settings")

// instanceRe matches an instance connection name: project:region:instance,
// where the project may carry a domain ("example.com:project").
var instanceRe = regexp.MustCompile(`^([a-z0-9.-]+:)?[a-z][a-z0-9-]*:[a-z0-9-]+:[a-z0-9-]+$`)

// ValidInstance reports whether s looks like an instance connection name.
func ValidInstance(s string) bool { return instanceRe.MatchString(s) }

// Config describes how to reach one Cloud SQL instance.
type Config struct {
	// Instance is the instance connection name (project:region:instance).
	Instance string
	// IPType is PrivateIP (default), PublicIP or PSC.
	IPType string
	// IAMAuth logs in with the credentials' IAM identity instead of a
	// database password (automatic IAM database authentication).
	IAMAuth bool
	// CredentialsFile is a service account key file (JSON); empty uses
	// Application Default Credentials (gcloud auth application-default
	// login, GOOGLE_APPLICATION_CREDENTIALS).
	CredentialsFile string
}

// DialFunc opens a network connection to addr ("host:port").
type DialFunc func(ctx context.Context, network, addr string) (net.Conn, error)

// Dialer opens connections to one instance. It is safe for concurrent
// use; Close releases it.
type Dialer struct {
	d        *cloudsqlconn.Dialer
	instance string
	opts     []cloudsqlconn.DialOption
}

// Check validates cfg without contacting Google.
func Check(cfg Config) error {
	if !ValidInstance(cfg.Instance) {
		return fmt.Errorf("%w: instance connection name %q must look like project:region:instance", ErrConfig, cfg.Instance)
	}
	_, err := dialOption(cfg.IPType)
	return err
}

// dialOption returns the connector option for an IP type ("" is private).
func dialOption(ipType string) (cloudsqlconn.DialOption, error) {
	switch ipType {
	case PrivateIP, "":
		return cloudsqlconn.WithPrivateIP(), nil
	case PublicIP:
		return cloudsqlconn.WithPublicIP(), nil
	case PSC:
		return cloudsqlconn.WithPSC(), nil
	}
	return nil, fmt.Errorf("%w: unknown IP type %q", ErrConfig, ipType)
}

// options returns the connector options for cfg. Certificates are
// refreshed lazily (on dial, no background goroutine while the app sits
// idle) and the connector's built-in metrics export to Google Cloud
// Monitoring is turned off.
func options(cfg Config, dial DialFunc) []cloudsqlconn.Option {
	opts := []cloudsqlconn.Option{
		cloudsqlconn.WithLazyRefresh(),
		cloudsqlconn.WithBuiltInMetrics(false),
		cloudsqlconn.WithApplicationName(ApplicationName),
	}
	if cfg.CredentialsFile != "" {
		opts = append(opts, cloudsqlconn.WithCredentialsFile(cfg.CredentialsFile))
	}
	if cfg.IAMAuth {
		opts = append(opts, cloudsqlconn.WithIAMAuthN())
	}
	if dial != nil {
		opts = append(opts, cloudsqlconn.WithDialFunc(dial))
	}
	return opts
}

// Open returns a Dialer for cfg. dial, when not nil, carries the
// connections to the instance (an SSH tunnel's dialer); the connector
// still calls the Cloud SQL Admin API directly over HTTPS. extra options
// come last (tests point the Admin API at a fake server).
func Open(ctx context.Context, cfg Config, dial DialFunc, extra ...cloudsqlconn.Option) (*Dialer, error) {
	if err := Check(cfg); err != nil {
		return nil, err
	}
	ipOpt, _ := dialOption(cfg.IPType)
	d, err := cloudsqlconn.NewDialer(ctx, append(options(cfg, dial), extra...)...)
	if err != nil {
		return nil, Explain(err)
	}
	return &Dialer{d: d, instance: cfg.Instance, opts: []cloudsqlconn.DialOption{ipOpt}}, nil
}

// Dial opens a connection to the instance; network and addr are ignored
// (the driver's placeholder address).
func (d *Dialer) Dial(ctx context.Context, _, _ string) (net.Conn, error) {
	c, err := d.d.Dial(ctx, d.instance, d.opts...)
	if err != nil {
		return nil, Explain(err)
	}
	return c, nil
}

// Close releases the dialer. Connections already open stay open.
func (d *Dialer) Close() error { return d.d.Close() }

// Explain prefixes err with "Cloud SQL" and adds a hint for the common
// setup problems: missing Google credentials, or an IP type the instance
// does not have.
func Explain(err error) error {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "could not find default credentials"):
		return fmt.Errorf("Cloud SQL: no Google credentials found; run \"gcloud auth application-default login\" or choose a service account key file: %w", err)
	case strings.Contains(msg, "does not have IP of type"):
		return fmt.Errorf("Cloud SQL: the instance has no IP of the chosen type; pick another IP type: %w", err)
	}
	return fmt.Errorf("Cloud SQL: %w", err)
}
