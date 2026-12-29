package server

import (
	"cmp"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"net"
	"time"
)

const defaultName = "jellyfin2plex.local"

type certificate struct {
	tls.Certificate
	selfSigned bool
}

func (s *Server) load(certPEM, keyPEM string) error {
	pair, err := tls.X509KeyPair([]byte(certPEM), []byte(keyPEM))
	if err != nil {
		return err
	}
	s.cert.Store(&certificate{Certificate: pair})
	return nil
}

// SetCertificate replaces the certificate, for connections made from now on. On an error the old one
// stays.
func (s *Server) SetCertificate(certPEM, keyPEM string) error {
	if err := s.load(certPEM, keyPEM); err != nil {
		return err
	}
	s.log.Info("TLS certificate replaced")
	return nil
}

// HasRealCert reports whether the certificate is one which was given, not one made here.
func (s *Server) HasRealCert() bool { return !s.cert.Load().selfSigned }

// selfSigned makes the certificate served until there is a real one.
func selfSigned(name string) (tls.Certificate, error) {
	name = cmp.Or(name, defaultName)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return tls.Certificate{}, err
	}
	now := time.Now()
	template := &x509.Certificate{
		Subject:               pkix.Name{CommonName: name},
		NotBefore:             now.Add(-time.Minute),
		NotAfter:              now.AddDate(10, 0, 0),
		BasicConstraintsValid: true,
		DNSNames:              []string{name, "localhost"},
		IPAddresses:           []net.IP{net.IPv4(127, 0, 0, 1)},
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		if name != defaultName {
			return selfSigned(defaultName) // a name which a certificate cannot hold
		}
		return tls.Certificate{}, err
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}, nil
}
