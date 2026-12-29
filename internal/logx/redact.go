package logx

import (
	"regexp"
	"strings"
)

const redacted = "REDACTED"

var (
	secretSuffix = regexp.MustCompile(`(?:tokens?|secret|passw(?:or)?d|apikey|signature|authorization|cookie|j2psig|claimcode|credential)$`)
	secretWhole  = regexp.MustCompile(`^(?:sig|pwd|auth|hmac|hdnts|hdnea)$`)

	userinfoRe = regexp.MustCompile(`(://)[^/\s?#"'<>\\]*@`)
	sessionRe  = regexp.MustCompile(`(?i)(/transcode/universal/session(?:/|%2F))[^/\s?"'\\%]+`)
	// Matching is leftmost and greedy, so a name is always taken from the start of its run.
	pairRe    = regexp.MustCompile(`([\w.-]+)=(["']?)([^&#?\s"'<>\\]+)`)
	encodedRe = regexp.MustCompile(`(?i)([\w.-]+)%3D`)
	jsonRe    = regexp.MustCompile(`"([\w.-]{1,64})(\\?"[ \t]*:[ \t]*\\?")([^"\\]+)`)
	elementRe = regexp.MustCompile(`(?i)<([\w-]{0,40}token)>[^<]+`)
	headerRe  = regexp.MustCompile(`(?i)(^|[^\w-])((?:proxy-)?authorization|(?:set-)?cookie|x-(?:emby|plex|mediabrowser)-token|x-api-key)(["']?[ \t]*:[ \t]*)[^\r\n]+`)
	bearerRe  = regexp.MustCompile(`\bBearer [\w.~+/=-]{8,}`)
	claimRe   = regexp.MustCompile(`(?i)\bclaim-[\w-]{4,}`)
)

// isSecretName reports whether a parameter or attribute key names a secret, ignoring case, '-' and '_'.
func isSecretName(name string) bool {
	n := strings.NewReplacer("-", "", "_", "").Replace(strings.ToLower(name))
	return secretSuffix.MatchString(n) || secretWhole.MatchString(n)
}

// replace calls fn with the groups of each match of re and substitutes its result.
func replace(re *regexp.Regexp, text string, fn func(groups []string) string) string {
	return re.ReplaceAllStringFunc(text, func(match string) string {
		return fn(re.FindStringSubmatch(match))
	})
}

// RedactText removes secrets from free text. This is defence in depth: do not log secrets in the first
// place. It runs in linear time on any input. Each test for a literal only saves a pass of a pattern.
func RedactText(text string) string {
	if strings.Contains(text, "://") {
		// URL userinfo
		text = userinfoRe.ReplaceAllString(text, "${1}"+redacted+"@")
	}
	if strings.Contains(text, "/") || strings.Contains(text, "%") {
		// Transcode session URLs, whose random path component grants access without a Plex token
		text = sessionRe.ReplaceAllString(text, "${1}"+redacted)
	}
	if strings.Contains(text, "=") {
		// name=value, as in query strings. A value stops at '?', so that a URL passed in one is looked at too.
		text = replace(pairRe, text, func(m []string) string {
			if isSecretName(m[1]) {
				return m[1] + "=" + m[2] + redacted
			}
			return m[0]
		})
	}
	if strings.Contains(text, "%") {
		text = redactEncoded(text)
	}
	if strings.Contains(text, `"`) {
		// "name": "value", as in JSON error bodies
		text = replace(jsonRe, text, func(m []string) string {
			if isSecretName(m[1]) {
				return `"` + m[1] + m[2] + redacted
			}
			return m[0]
		})
	}
	if strings.Contains(text, "<") {
		// <authToken>value</authToken>
		text = elementRe.ReplaceAllString(text, "<${1}>"+redacted)
	}
	if strings.Contains(text, ":") {
		// Header lines: the rest of the line is the value
		text = headerRe.ReplaceAllString(text, "${1}${2}${3}"+redacted)
	}
	if strings.Contains(text, "Bearer ") {
		text = bearerRe.ReplaceAllString(text, "Bearer "+redacted)
	}
	if strings.Contains(text, "-") {
		text = claimRe.ReplaceAllString(text, "claim-"+redacted)
	}
	return text
}

// redactEncoded does the same as for name=value inside an encoded URL, where the name carries the end
// of the preceding %3F or %26. The value ends at the next %26, which needs a scan by hand.
func redactEncoded(text string) string {
	var out strings.Builder
	for {
		loc := encodedRe.FindStringSubmatchIndex(text)
		if loc == nil {
			out.WriteString(text)
			return out.String()
		}
		name, start := text[loc[2]:loc[3]], loc[1]
		end := start
		for end < len(text) && !strings.ContainsRune("&# \t\n\f\r\"'<>\\", rune(text[end])) &&
			!strings.HasPrefix(text[end:], "%26") {
			end++
		}
		if len(name) >= 2 && (strings.EqualFold(name[:2], "3F") || name[:2] == "26") {
			name = name[2:]
		}
		if end > start && isSecretName(name) {
			out.WriteString(text[:start])
			out.WriteString(redacted)
		} else {
			out.WriteString(text[:end])
		}
		text = text[end:]
	}
}
