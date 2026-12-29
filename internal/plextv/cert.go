package plextv

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	csrBackoff       = 24 * time.Hour // after a request which failed: plex.tv limits them
	renewBefore      = 30 * 24 * time.Hour
	certPollInterval = 3 * time.Second
	certWait         = 90 * time.Second
)

// EnsureCertificate requests a plex.direct certificate if there is none, or it expires soon, or force is
// set. It reports whether there is one which needs nothing done. Only one request runs at a time.
func (r *Registrar) EnsureCertificate(force bool) bool {
	r.mu.Lock()
	e, state := r.period, r.store.State()
	if !state.Claimed() {
		r.mu.Unlock()
		return false
	}
	// A request made under an earlier claim is for another account: it is not shared.
	if running := r.certFlight; running != nil && running.claim == e {
		r.mu.Unlock()
		<-running.done
		return running.issued
	}
	if !force {
		leaf, err := storedLeaf(state.Certificate)
		if err == nil && time.Until(leaf.NotAfter) >= renewBefore {
			r.mu.Unlock()
			return true
		}
		if time.Since(state.Certificate.LastCSRAttemptAt) < csrBackoff {
			r.mu.Unlock()
			r.log.Debug("Not asking for a plex.direct certificate again within 24h of the last request")
			return false
		}
	}
	f := &certFlight{claim: e, done: make(chan struct{})}
	r.certFlight = f
	r.mu.Unlock()

	f.issued = r.requestCertificate(e, state.Account.Token)

	r.mu.Lock()
	if r.certFlight == f {
		r.certFlight = nil
	}
	r.mu.Unlock()
	close(f.done)
	return f.issued
}

type certFlight struct {
	claim  *claimPeriod
	done   chan struct{}
	issued bool
}

func (r *Registrar) requestCertificate(e *claimPeriod, token string) bool {
	_, state := r.current()
	reason, invalidIn := "missing", int64(0)
	if leaf, err := storedLeaf(state.Certificate); err == nil {
		reason, invalidIn = "expiring", int64(time.Until(leaf.NotAfter)/time.Second)
	}
	r.commit(e, func(s *store.State) {
		s.Certificate.LastCSRAttemptAt = time.Now()
		s.Certificate.LastCSRError = ""
	})

	issued, err := r.issueCertificate(e, token, reason, invalidIn)
	if err == nil {
		return issued
	}
	if e.ctx.Err() != nil {
		return false // unclaimed, or shutting down
	}
	message := err.Error()
	if refusal, ok := errors.AsType[*Error](err); ok {
		message += " (" + refusal.Body + ")"
	}
	message = logx.RedactText(message)
	r.log.Warn("Failed to acquire a plex.direct certificate", "err", message)
	r.commit(e, func(s *store.State) { s.Certificate.LastCSRError = message })
	return false
}

func (r *Registrar) issueCertificate(e *claimPeriod, token, reason string, invalidIn int64) (bool, error) {
	ctx := e.ctx
	r.log.Info("Requesting a plex.direct certificate", "reason", reason)
	subject, err := r.server.certificateSubject(ctx, token)
	if err != nil {
		return false, err
	}
	csrPEM, keyPEM, err := newCSR(subject)
	if err != nil {
		return false, err
	}
	if err := r.server.uploadCSR(ctx, token, csrPEM, reason, invalidIn); err != nil {
		return false, err
	}

	for deadline := time.Now().Add(certWait); time.Now().Before(deadline); {
		select {
		case <-ctx.Done():
			return false, ctx.Err()
		case <-time.After(certPollInterval):
		}
		status, body, err := r.server.downloadCertificate(ctx, token)
		if err != nil {
			return false, err
		}
		chain := certificateChain(body)
		if status == 202 || chain == "" {
			continue
		}
		// This also checks that the certificate is for the key.
		leaf, err := parseLeaf(chain, keyPEM)
		if err != nil {
			return false, fmt.Errorf("the certificate issued cannot be used: %w", err)
		}
		hash := subject.hash
		if match := wildcardName.FindStringSubmatch(leaf.Subject.CommonName + "\n" + strings.Join(leaf.DNSNames, "\n")); match != nil {
			hash = strings.ToLower(match[1])
		}
		name := "*." + hash + ".plex.direct"
		ok := r.commit(e, func(s *store.State) {
			s.Certificate.CertPEM, s.Certificate.KeyPEM = chain, keyPEM
			s.Certificate.Hash, s.Certificate.Subject = hash, name
			s.Certificate.UpdatedAt, s.Certificate.NotAfter = time.Now(), leaf.NotAfter
			s.Certificate.LastCSRError = ""
		})
		if !ok {
			return false, nil
		}
		r.log.Info("Issued and saved a plex.direct certificate", "subject", name, "notAfter", leaf.NotAfter)
		if err := r.options.SetCertificate(chain, keyPEM); err != nil {
			return false, fmt.Errorf("the certificate issued cannot be served: %w", err)
		}
		// So that plex.tv learns at once that HTTPS works.
		r.background(func() { r.publish(context.Background()) })
		return true, nil
	}
	return false, fmt.Errorf("the plex.direct certificate was not ready within %s", certWait)
}

// parseLeaf returns the first certificate of a chain, if it and the key make a pair.
func parseLeaf(chainPEM, keyPEM string) (*x509.Certificate, error) {
	pair, err := tls.X509KeyPair([]byte(chainPEM), []byte(keyPEM))
	if err != nil {
		return nil, err
	}
	return x509.ParseCertificate(pair.Certificate[0])
}

func storedLeaf(c store.Certificate) (*x509.Certificate, error) {
	return parseLeaf(c.CertPEM, c.KeyPEM)
}

// certificateChain finds the certificates in an answer: PEM, JSON holding PEM, or a single DER one.
// Anything else gives "".
func certificateChain(body []byte) string {
	pemBlocks := func(text []byte) string {
		var chain strings.Builder
		for {
			block, rest := pem.Decode(text)
			if block == nil {
				return chain.String()
			}
			if block.Type == "CERTIFICATE" {
				chain.Write(pem.EncodeToMemory(block))
			}
			text = rest
		}
	}
	var answer struct{ Cert, Certificate, Chain string }
	if json.Unmarshal(body, &answer) == nil {
		text := slices.DeleteFunc([]string{answer.Cert, answer.Certificate, answer.Chain},
			func(s string) bool { return s == "" })
		if len(text) == 0 {
			return ""
		}
		return pemBlocks([]byte(text[0]))
	}
	if chain := pemBlocks(body); chain != "" {
		return chain
	}
	if len(body) > 100 && body[0] == 0x30 {
		return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: body}))
	}
	return ""
}

// newCSR makes a key and a signing request for it as Plex Media Server does: the subject exactly as
// plex.tv gave it, no extensions (its CA adds the names) and the older PEM label.
func newCSR(subject certificateSubject) (csrPEM, keyPEM string, err error) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		return "", "", err
	}
	template := &x509.CertificateRequest{
		RawSubject:         subject.raw,
		Subject:            pkix.Name{CommonName: "*." + subject.hash + ".plex.direct"},
		SignatureAlgorithm: x509.SHA256WithRSA,
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, template, key)
	if err != nil {
		return "", "", err
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return "", "", err
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "NEW CERTIFICATE REQUEST", Bytes: der})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})), nil
}
