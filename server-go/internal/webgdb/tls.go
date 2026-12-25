package webgdb

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

const (
	caCertFile   = "ca.pem"
	leafCertFile = "cert.pem"
	leafKeyFile  = "key.pem"
)

type tlsMaterial struct {
	cert      tls.Certificate
	certPath  string
	keyPath   string
	caPath    string
	hosts     []string
	generated bool
}

// loadOrCreateTLSMaterial returns a server certificate. When no explicit
// cert/key pair is configured it creates a local CA and a server certificate
// signed by that CA under cfg.TLSDir, so agents only need to trust ca.pem.
func loadOrCreateTLSMaterial(cfg Config) (*tlsMaterial, error) {
	if cfg.TLSCertFile != "" || cfg.TLSKeyFile != "" {
		if cfg.TLSCertFile == "" || cfg.TLSKeyFile == "" {
			return nil, fmt.Errorf("both -tls-cert and -tls-key are required")
		}
		cert, err := tls.LoadX509KeyPair(cfg.TLSCertFile, cfg.TLSKeyFile)
		if err != nil {
			return nil, fmt.Errorf("load TLS certificate: %w", err)
		}
		return &tlsMaterial{
			cert:     cert,
			certPath: cfg.TLSCertFile,
			keyPath:  cfg.TLSKeyFile,
			hosts:    certificateHosts(cert, nil),
		}, nil
	}

	dir := cfg.TLSDir
	if dir == "" {
		dir = filepath.Join(cfg.Root, ".webgdb", "tls")
	}
	caPath := filepath.Join(dir, caCertFile)
	certPath := filepath.Join(dir, leafCertFile)
	keyPath := filepath.Join(dir, leafKeyFile)

	all := []string{caPath, certPath, keyPath}
	present := 0
	for _, path := range all {
		if _, err := os.Stat(path); err == nil {
			present++
		} else if !os.IsNotExist(err) {
			return nil, fmt.Errorf("stat %s: %w", path, err)
		}
	}
	if present == len(all) {
		cert, err := tls.LoadX509KeyPair(certPath, keyPath)
		if err != nil {
			return nil, fmt.Errorf("load TLS certificate from %s: %w", dir, err)
		}
		return &tlsMaterial{
			cert:     cert,
			certPath: certPath,
			keyPath:  keyPath,
			caPath:   caPath,
			hosts:    certificateHosts(cert, nil),
		}, nil
	}
	if present != 0 {
		return nil, fmt.Errorf(
			"incomplete TLS material in %s (found %d of %d files); remove the directory or restore %s, %s, %s",
			dir, present, len(all), caCertFile, leafCertFile, leafKeyFile,
		)
	}

	dnsNames, ipAddresses := gatherTLSHosts(cfg)
	caPEM, certPEM, keyPEM, err := generateLocalTLS(dnsNames, ipAddresses)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("create TLS directory %s: %w", dir, err)
	}
	files := []struct {
		path string
		data []byte
		mode os.FileMode
	}{
		{caPath, caPEM, 0o644},
		{certPath, certPEM, 0o644},
		{keyPath, keyPEM, 0o600},
	}
	for _, file := range files {
		if err := os.WriteFile(file.path, file.data, file.mode); err != nil {
			return nil, fmt.Errorf("write %s: %w", file.path, err)
		}
	}

	cert, err := tls.LoadX509KeyPair(certPath, keyPath)
	if err != nil {
		return nil, fmt.Errorf("load generated TLS certificate: %w", err)
	}
	return &tlsMaterial{
		cert:      cert,
		certPath:  certPath,
		keyPath:   keyPath,
		caPath:    caPath,
		hosts:     certificateHosts(cert, nil),
		generated: true,
	}, nil
}

func certificateHosts(cert tls.Certificate, extra []string) []string {
	set := make(map[string]struct{})
	add := func(value string) {
		value = strings.TrimSpace(strings.ToLower(value))
		if value != "" {
			set[value] = struct{}{}
		}
	}
	add("localhost")
	for _, host := range extra {
		add(host)
	}
	if len(cert.Certificate) > 0 {
		if parsed, err := x509.ParseCertificate(cert.Certificate[0]); err == nil {
			for _, name := range parsed.DNSNames {
				add(name)
			}
			for _, ip := range parsed.IPAddresses {
				add(ip.String())
			}
		}
	}
	hosts := make([]string, 0, len(set))
	for host := range set {
		hosts = append(hosts, host)
	}
	sort.Strings(hosts)
	return hosts
}

// gatherTLSHosts builds the SAN list for a newly generated local certificate.
func gatherTLSHosts(cfg Config) ([]string, []net.IP) {
	dnsSet := map[string]struct{}{"localhost": {}}
	ipSet := map[string]net.IP{
		"127.0.0.1": net.ParseIP("127.0.0.1"),
		"::1":       net.ParseIP("::1"),
	}
	addHost := func(value string) {
		value = strings.TrimSpace(value)
		if value == "" {
			return
		}
		if host, _, err := net.SplitHostPort(value); err == nil {
			value = host
		}
		value = strings.Trim(value, "[]")
		if value == "" {
			return
		}
		if ip := net.ParseIP(value); ip != nil {
			ipSet[ip.String()] = ip
			return
		}
		dnsSet[strings.ToLower(value)] = struct{}{}
	}

	if hostname, err := os.Hostname(); err == nil {
		addHost(hostname)
	}
	if interfaces, err := net.Interfaces(); err == nil {
		for _, iface := range interfaces {
			addresses, err := iface.Addrs()
			if err != nil {
				continue
			}
			for _, address := range addresses {
				var ip net.IP
				switch v := address.(type) {
				case *net.IPNet:
					ip = v.IP
				case *net.IPAddr:
					ip = v.IP
				}
				if ip == nil || ip.IsUnspecified() || ip.IsMulticast() {
					continue
				}
				ipSet[ip.String()] = ip
			}
		}
	}
	for _, host := range cfg.TLSHosts {
		addHost(host)
	}
	if cfg.PublicMCPURL != "" {
		if parsed, err := url.Parse(cfg.PublicMCPURL); err == nil {
			addHost(parsed.Host)
		}
	}
	if host, _, err := net.SplitHostPort(cfg.HTTPSAddr); err == nil && host != "" {
		if host != "0.0.0.0" && host != "::" {
			addHost(host)
		}
	}

	dnsNames := make([]string, 0, len(dnsSet))
	for name := range dnsSet {
		dnsNames = append(dnsNames, name)
	}
	sort.Strings(dnsNames)
	ipAddresses := make([]net.IP, 0, len(ipSet))
	ipKeys := make([]string, 0, len(ipSet))
	for key := range ipSet {
		ipKeys = append(ipKeys, key)
	}
	sort.Strings(ipKeys)
	for _, key := range ipKeys {
		ipAddresses = append(ipAddresses, ipSet[key])
	}
	return dnsNames, ipAddresses
}

func generateLocalTLS(dnsNames []string, ipAddresses []net.IP) ([]byte, []byte, []byte, error) {
	now := time.Now()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("generate CA key: %w", err)
	}
	caSerial, err := randomSerial()
	if err != nil {
		return nil, nil, nil, err
	}
	caTemplate := &x509.Certificate{
		SerialNumber: caSerial,
		Subject: pkix.Name{
			CommonName:   "webgdb local CA",
			Organization: []string{"webgdb"},
		},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.AddDate(10, 0, 0),
		IsCA:                  true,
		BasicConstraintsValid: true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTemplate, caTemplate, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("create CA certificate: %w", err)
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("generate server key: %w", err)
	}
	leafSerial, err := randomSerial()
	if err != nil {
		return nil, nil, nil, err
	}
	leafTemplate := &x509.Certificate{
		SerialNumber: leafSerial,
		Subject: pkix.Name{
			CommonName:   "webgdb server",
			Organization: []string{"webgdb"},
		},
		NotBefore:             now.Add(-time.Hour),
		NotAfter:              now.AddDate(5, 0, 0),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		BasicConstraintsValid: true,
		DNSNames:              dnsNames,
		IPAddresses:           ipAddresses,
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTemplate, caTemplate, &leafKey.PublicKey, caKey)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("create server certificate: %w", err)
	}

	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	keyDER, err := x509.MarshalECPrivateKey(leafKey)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("marshal server key: %w", err)
	}
	keyPEM := pem.EncodeToMemory(&pem.Block{Type: "EC PRIVATE KEY", Bytes: keyDER})
	return caPEM, leafPEM, keyPEM, nil
}

func randomSerial() (*big.Int, error) {
	limit := new(big.Int).Lsh(big.NewInt(1), 128)
	serial, err := rand.Int(rand.Reader, limit)
	if err != nil {
		return nil, fmt.Errorf("generate certificate serial: %w", err)
	}
	return serial, nil
}
