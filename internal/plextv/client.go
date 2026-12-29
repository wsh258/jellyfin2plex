// Package plextv is the server's side of plex.tv: claiming, the certificate, publishing and the list of
// those who may use the server.
package plextv

import (
	"bytes"
	"cmp"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

const (
	authURL        = "https://app.plex.tv/auth"
	requestTimeout = 25 * time.Second
	uploadTimeout  = 30 * time.Second
	certTimeout    = 20 * time.Second
	// Far more than any answer of plex.tv.
	maxResponse  = 4 << 20
	maxErrorBody = 400
)

// Error is a refusal by plex.tv.
type Error struct {
	Status       int
	Method, Path string // without the query, which may hold a token
	Body         string // the start of the answer; redact before showing it
}

func (e *Error) Error() string {
	return fmt.Sprintf("plex.tv %s %s failed with HTTP %d", e.Method, e.Path, e.Status)
}

// identity is what a client says about itself.
type identity struct {
	product, version, clientID, deviceName, device, platform, platformVersion, provides string
}

// client talks to plex.tv under one identity.
type client struct {
	identity identity
	plexTV   string
	servers  string
	http     *http.Client
}

func newClient(id identity, transport http.RoundTripper) *client {
	plexTV, servers := endpoints()
	return &client{id, plexTV, servers, &http.Client{Transport: transport, CheckRedirect: redirect}}
}

// redirect follows as a browser would, but does not hand the token or the query to another host, nor
// give up TLS.
func redirect(req *http.Request, via []*http.Request) error {
	if len(via) >= 10 {
		return errors.New("too many redirects")
	}
	if via[0].URL.Scheme == "https" && req.URL.Scheme != "https" {
		return errors.New("redirected away from HTTPS")
	}
	req.Header.Del("Referer")
	if req.URL.Host != via[0].URL.Host {
		req.Header.Del("X-Plex-Token")
	}
	return nil
}

type call struct {
	method      string
	servers     bool // servers.plex.tv rather than plex.tv
	path        string
	query       url.Values
	token       string // sent as a header
	accept      string
	contentType string
	body        []byte
	timeout     time.Duration
}

func (c *client) do(ctx context.Context, in call) (int, []byte, error) {
	ctx, cancel := context.WithTimeout(ctx, cmp.Or(in.timeout, requestTimeout))
	defer cancel()

	target := c.plexTV
	if in.servers {
		target = c.servers
	}
	target += in.path
	if query := in.query.Encode(); query != "" {
		target += "?" + query
	}
	fail := func(err error) (int, []byte, error) {
		// The URL, which the error of net/http quotes, may hold a token.
		if wrapped, ok := errors.AsType[*url.Error](err); ok {
			err = wrapped.Err
		}
		return 0, nil, fmt.Errorf("plex.tv %s %s: %w", in.method, in.path, err)
	}

	req, err := http.NewRequestWithContext(ctx, in.method, target, bytes.NewReader(in.body))
	if err != nil {
		return fail(err)
	}
	id := c.identity
	for name, value := range map[string]string{
		"Accept":                   in.accept,
		"Content-Type":             in.contentType,
		"X-Plex-Product":           id.product,
		"X-Plex-Version":           id.version,
		"X-Plex-Client-Identifier": id.clientID,
		"X-Plex-Device-Name":       id.deviceName,
		"X-Plex-Device":            id.device,
		"X-Plex-Platform":          id.platform,
		"X-Plex-Platform-Version":  id.platformVersion,
		"X-Plex-Provides":          id.provides,
		"X-Plex-Token":             in.token,
	} {
		if value != "" {
			req.Header.Set(name, value)
		}
	}
	res, err := c.http.Do(req)
	if err != nil {
		return fail(err)
	}
	defer res.Body.Close()
	body, err := io.ReadAll(io.LimitReader(res.Body, maxResponse+1))
	if err != nil {
		return fail(err)
	}
	if len(body) > maxResponse {
		return fail(errors.New("the answer is too large"))
	}
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return 0, nil, &Error{res.StatusCode, in.method, in.path, string(body[:min(len(body), maxErrorBody)])}
	}
	return res.StatusCode, body, nil
}

const (
	acceptJSON = "application/json"
	acceptXML  = "application/xml"
)

type pin struct {
	ID        int    `json:"id"`
	Code      string `json:"code"`
	AuthToken string `json:"authToken"`
}

func (c *client) createPIN(ctx context.Context) (pin, error) {
	_, body, err := c.do(ctx, call{method: "POST", path: "/api/v2/pins",
		query: url.Values{"strong": {"true"}}, accept: acceptJSON})
	var p pin
	if err == nil {
		err = decodeJSON(body, &p)
	}
	return p, err
}

func (c *client) checkPIN(ctx context.Context, id int, code string) (pin, error) {
	_, body, err := c.do(ctx, call{method: "GET", path: "/api/v2/pins/" + strconv.Itoa(id),
		query: url.Values{"code": {code}}, accept: acceptJSON})
	var p pin
	if err == nil {
		err = decodeJSON(body, &p)
	}
	return p, err
}

// signInURL is where the user approves a PIN.
func (c *client) signInURL(p pin) string {
	return authURL + "#?" + url.Values{
		"clientID":                    {c.identity.clientID},
		"code":                        {p.Code},
		"context[device][product]":    {c.identity.product},
		"context[device][version]":    {c.identity.version},
		"context[device][platform]":   {c.identity.platform},
		"context[device][deviceName]": {c.identity.deviceName},
	}.Encode()
}

func (c *client) claimToken(ctx context.Context, userToken string) (string, error) {
	_, body, err := c.do(ctx, call{method: "GET", path: "/api/claim/token.json", token: userToken, accept: acceptJSON})
	if err != nil {
		return "", err
	}
	var answer struct {
		Token string `json:"token"`
	}
	if decodeJSON(body, &answer) != nil || !strings.HasPrefix(answer.Token, "claim-") {
		return "", errors.New("unexpected claim token response from plex.tv")
	}
	return answer.Token, nil
}

// exchangeClaim turns a claim token into the server's token. Only for the server identity.
func (c *client) exchangeClaim(ctx context.Context, claimToken string) (string, error) {
	_, body, err := c.do(ctx, call{method: "POST", path: "/api/claim/exchange",
		query: url.Values{"token": {claimToken}}, accept: acceptXML})
	if err != nil {
		return "", err
	}
	token := authToken(string(body))
	if token == "" {
		return "", errors.New("the claim exchange response had no authentication token")
	}
	return token, nil
}

type plexAccount struct {
	ID           int64  `json:"id"`
	Username     string `json:"username"`
	Title        string `json:"title"`
	FriendlyName string `json:"friendlyName"`
	Email        string `json:"email"`
	Thumb        string `json:"thumb"`
}

// user is the account a token belongs to.
func (c *client) user(ctx context.Context, token string) (plexAccount, error) {
	_, body, err := c.do(ctx, call{method: "GET", servers: true, path: "/api/v2/user",
		query: url.Values{"includeSubscriptions": {"1"}}, token: token, accept: acceptJSON})
	var account plexAccount
	if err == nil {
		err = decodeJSON(body, &account)
	}
	if err == nil && account.ID == 0 {
		err = errors.New("the plex.tv /api/v2/user response has no id")
	}
	if account.Username == "" {
		account.Username = account.Title
	}
	if account.Username == "" {
		account.Username = strconv.FormatInt(account.ID, 10)
	}
	return account, err
}

type publishFlags struct{ https bool }

func (c *client) publishConnections(ctx context.Context, token string, uris []string, flags publishFlags) error {
	query := url.Values{"Connection[][uri]": uris}
	if len(uris) == 0 {
		query["Connection[][uri]"] = []string{""}
	}
	https := "0"
	if flags.https {
		https = "1"
	}
	query.Set("httpsEnabled", https)
	query.Set("httpsRequired", "0")
	query.Set("dnsRebindingProtection", "0")
	query.Set("natLoopbackSupported", "0")
	_, _, err := c.do(ctx, call{method: "PUT", path: "/devices/" + url.PathEscape(c.identity.clientID),
		query: query, token: token, accept: acceptXML})
	return err
}

type registration struct {
	name      string
	port      int
	version   string
	addresses []string
	libraries []library
}

type library struct {
	key                     int
	kind, title, uniqueName string
}

var escapeXML = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&apos;").Replace

// registrationDate is the time as Plex Media Server writes it in servers.xml.
func registrationDate(now time.Time) string {
	v := uint64(now.UnixMilli()) * 1000 &^ 0xf
	v ^= (v >> 3) & 0x38
	v ^= (v >> 3) & 0x7
	return strconv.FormatUint(v, 10)
}

func (c *client) register(ctx context.Context, token string, r registration) error {
	var xml strings.Builder
	fmt.Fprintf(&xml, `<?xml version="1.0" encoding="UTF-8"?>`+"\n"+`<MediaContainer size="%d">`+"\n", 1+len(r.libraries))
	fmt.Fprintf(&xml, `  <Server name="%s" localAddresses="%s" port="%d" machineIdentifier="%s" version="%s" date="%s" relay="0" />`+"\n",
		escapeXML(r.name), escapeXML(strings.Join(r.addresses, ",")), r.port, escapeXML(c.identity.clientID),
		escapeXML(r.version), registrationDate(time.Now()))
	for _, l := range r.libraries {
		fmt.Fprintf(&xml, `  <Directory key="%d" type="%s" title="%s" uuid="%s" />`+"\n",
			l.key, escapeXML(l.kind), escapeXML(l.title), escapeXML(l.uniqueName))
	}
	xml.WriteString("</MediaContainer>\n")
	_, _, err := c.do(ctx, call{method: "POST", servers: true, path: "/servers.xml",
		query: url.Values{"auth_token": {token}}, body: []byte(xml.String()), contentType: acceptXML, accept: acceptXML})
	return err
}

// accessTokens is the list of tokens which may use the server. An empty result means that nobody is
// listed; any failure to fetch the list is an error.
func (c *client) accessTokens(ctx context.Context, token string) ([]string, error) {
	_, body, err := c.do(ctx, call{method: "GET",
		path:  "/api/servers/" + url.PathEscape(c.identity.clientID) + "/access_tokens.xml",
		token: token, accept: acceptXML})
	if err != nil {
		return nil, err
	}
	return parseAccessTokens(string(body))
}

// Attribute values may contain ">", so elements are matched with their quoted strings.
const xmlAttrs = `(?:[^<>"']|"[^"]*"|'[^']*')*`

var (
	listRoot      = regexp.MustCompile(`^<(MediaContainer|access_tokens)(?:[\s/]` + xmlAttrs + `)?>`)
	tokenElement  = regexp.MustCompile(`(?i)<(?:access_token|token)(?:[\s/]` + xmlAttrs + `)?>`)
	xmlComment    = regexp.MustCompile(`(?s)<!--.*?-->`)
	xmlDecl       = regexp.MustCompile(`^<\?xml[^>]*\?>`)
	tokenAttr     = attribute("token")
	unescapeXML   = strings.NewReplacer("&quot;", `"`, "&apos;", "'", "&lt;", "<", "&gt;", ">", "&amp;", "&").Replace
	tokenElemBody = regexp.MustCompile(`(?i)<authentication-token>\s*([^<\s]+)\s*</authentication-token>`)
	authTokenAttr = []*regexp.Regexp{attribute("authenticationToken"), attribute("authToken")}
)

func attribute(name string) *regexp.Regexp {
	return regexp.MustCompile(`(?i)\b` + name + `\s*=\s*"([^"]*)"`)
}

func attr(re *regexp.Regexp, xml string) string {
	if m := re.FindStringSubmatch(xml); m != nil {
		return unescapeXML(m[1])
	}
	return ""
}

// parseAccessTokens reads access_tokens.xml. It fails unless the whole document is there, so that an
// error page or a truncated answer is never mistaken for a list with nobody on it.
func parseAccessTokens(document string) ([]string, error) {
	trim := func(s string) string { return strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(s), "\uFEFF")) }
	doc := trim(xmlComment.ReplaceAllString(document, ""))
	doc = trim(xmlDecl.ReplaceAllString(doc, ""))
	root := listRoot.FindStringSubmatch(doc)
	incomplete := errors.New("the plex.tv access list is not a complete XML document of the expected kind")
	if root == nil {
		return nil, incomplete
	}
	selfClosing := strings.HasSuffix(root[0], "/>")
	if selfClosing && doc != root[0] || !selfClosing && !strings.HasSuffix(doc, "</"+root[1]+">") {
		return nil, incomplete
	}

	var tokens []string
	seen := map[string]bool{}
	for _, element := range tokenElement.FindAllString(doc, -1) {
		token := attr(tokenAttr, element)
		if token == "" {
			return nil, errors.New("the plex.tv access list has an entry without a token")
		}
		if !seen[token] {
			seen[token] = true
			tokens = append(tokens, token)
		}
	}
	if len(tokens) == 0 && !selfClosing {
		end := strings.LastIndex(doc, "</")
		if end >= len(root[0]) && strings.TrimSpace(doc[len(root[0]):end]) != "" {
			return nil, errors.New("the plex.tv access list has unrecognised contents")
		}
	}
	return tokens, nil
}

// authToken finds the token in an answer, in whichever of its forms it comes.
func authToken(body string) string {
	if m := tokenElemBody.FindStringSubmatch(body); m != nil {
		return m[1]
	}
	if strings.HasPrefix(strings.TrimSpace(body), "{") {
		var answer struct {
			AuthToken           string `json:"authToken"`
			AuthenticationToken string `json:"authenticationToken"`
			User                struct {
				AuthToken string `json:"authToken"`
			} `json:"user"`
		}
		if decodeJSON([]byte(body), &answer) != nil {
			return ""
		}
		for _, token := range []string{answer.AuthToken, answer.AuthenticationToken, answer.User.AuthToken} {
			if token != "" {
				return token
			}
		}
		return ""
	}
	for _, re := range authTokenAttr {
		if token := attr(re, body); token != "" {
			return token
		}
	}
	return ""
}

// decodeJSON reads an answer. The error does not quote it.
func decodeJSON(body []byte, into any) error {
	if json.Unmarshal(body, into) != nil {
		return errors.New("plex.tv answered with something unexpected")
	}
	return nil
}

var serverHost = regexp.MustCompile(`(?i)<Server\b[^>]*\bhost="([^"]+)"`)

// pubsubServers are the hosts which announce changes to the server.
func (c *client) pubsubServers(ctx context.Context, token string) ([]string, error) {
	_, body, err := c.do(ctx, call{method: "GET", path: "/services/pubsub/servers", token: token, accept: acceptXML})
	if err != nil {
		return nil, err
	}
	var hosts []string
	for _, m := range serverHost.FindAllStringSubmatch(string(body), -1) {
		if host := strings.TrimSpace(m[1]); host != "" {
			hosts = append(hosts, host)
		}
	}
	if len(hosts) == 0 {
		return nil, errors.New("plex.tv returned an empty pubsub server list")
	}
	return hosts, nil
}

type certificateSubject struct {
	hash string
	raw  []byte // the subject as DER, if plex.tv gave it
}

var (
	wildcardName   = regexp.MustCompile(`(?i)\*\.([0-9a-z]+)\.plex\.direct`)
	commonNameAttr = attribute("commonName")
	subjectAttr    = attribute("subject")
)

func (c *client) devicePath(rest string) string {
	return "/api/v2/devices/" + url.PathEscape(c.identity.clientID) + "/certificate/" + rest
}

func (c *client) certificateSubject(ctx context.Context, token string) (certificateSubject, error) {
	_, body, err := c.do(ctx, call{method: "GET", servers: true, path: c.devicePath("subject"), token: token, accept: acceptXML})
	if err != nil {
		return certificateSubject{}, err
	}
	name := attr(commonNameAttr, string(body))
	if name == "" {
		name = string(body)
	}
	match := wildcardName.FindStringSubmatch(name)
	if match == nil {
		return certificateSubject{}, errors.New("the plex.tv certificate subject has no plex.direct wildcard name")
	}
	subject := certificateSubject{hash: strings.ToLower(match[1])}
	der, err := base64.StdEncoding.DecodeString(strings.TrimSpace(attr(subjectAttr, string(body))))
	if err == nil && len(der) > 0 && der[0] == 0x30 {
		subject.raw = der
	}
	return subject, nil
}

// uploadCSR sends the request as Plex Media Server does: one multipart part named "file", without a file
// name.
func (c *client) uploadCSR(ctx context.Context, token, csrPEM, reason string, invalidIn int64) error {
	boundary := "----jellyfin2plex" + strconv.FormatInt(time.Now().UnixMilli(), 16)
	if !strings.HasSuffix(csrPEM, "\n") {
		csrPEM += "\n"
	}
	body := "--" + boundary + "\r\n" +
		`Content-Disposition: form-data; name="file"` + "\r\n" +
		"Content-Type: application/x-pem-file\r\n\r\n" +
		csrPEM + "\r\n--" + boundary + "--\r\n"
	_, _, err := c.do(ctx, call{method: "PUT", servers: true, path: c.devicePath("csr"),
		query: url.Values{"reason": {reason}, "invalidIn": {strconv.FormatInt(invalidIn, 10)}},
		token: token, body: []byte(body), contentType: "multipart/form-data; boundary=" + boundary,
		accept: "application/xml, application/json;q=0.9", timeout: uploadTimeout})
	return err
}

// downloadCertificate returns status 202 while the certificate is not ready.
func (c *client) downloadCertificate(ctx context.Context, token string) (int, []byte, error) {
	return c.do(ctx, call{method: "GET", servers: true, path: c.devicePath("download"), token: token,
		accept: "application/x-pem-file, application/json;q=0.9, */*;q=0.8", timeout: certTimeout})
}
