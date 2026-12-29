// Package plexapi answers the requests of Plex clients.
package plexapi

import (
	"bytes"
	"encoding/json"
	"encoding/xml"
	"io"
	"net/http"
	"strconv"
	"strings"
)

// Response structs are tagged for both XML and JSON. In XML the simple fields are attributes and the
// structs and slices are child elements. In JSON an `omitzero` slice is left out when nil but not when
// empty. An item whose element name depends on its type has an `XMLName xml.Name` with `json:"-"`,
// set from ElementName.

// Flag is a boolean, which Plex writes as 0 or 1 in XML.
type Flag bool

// MarshalXMLAttr implements xml.MarshalerAttr.
func (f Flag) MarshalXMLAttr(name xml.Name) (xml.Attr, error) {
	value := "0"
	if f {
		value = "1"
	}
	return xml.Attr{Name: name, Value: value}, nil
}

// ElementName is the XML element of a metadata item of the given type.
func ElementName(itemType string) string {
	switch itemType {
	case "movie", "episode", "clip", "trailer":
		return "Video"
	case "track":
		return "Track"
	case "photo":
		return "Photo"
	}
	return "Directory"
}

func wantsJSON(r *http.Request) bool {
	return strings.Contains(strings.ToLower(strings.Join(r.Header.Values("Accept"), ",")), "application/json") ||
		strings.Contains(r.RequestURI, "X-Plex-Format=json")
}

// marshal writes body as the element, or JSON member, of the given name.
func marshal(name string, body any, asJSON bool) ([]byte, error) {
	var out bytes.Buffer
	if asJSON {
		out.WriteString(`{"` + name + `":`)
		encoder := json.NewEncoder(&out)
		encoder.SetEscapeHTML(false)
		if err := encoder.Encode(body); err != nil {
			return nil, err
		}
		out.Truncate(out.Len() - 1) // the encoder's newline
		out.WriteString("}\n")
		return out.Bytes(), nil
	}
	out.WriteString(xml.Header)
	if err := xml.NewEncoder(&out).EncodeElement(body, xml.StartElement{Name: xml.Name{Local: name}}); err != nil {
		return nil, err
	}
	out.WriteByte('\n')
	return out.Bytes(), nil
}

// Send answers with a MediaContainer, as XML or JSON as the client asked.
func Send(w http.ResponseWriter, r *http.Request, container any) error {
	return SendElement(w, r, "MediaContainer", container)
}

// SendElement is Send with another outermost name.
func SendElement(w http.ResponseWriter, r *http.Request, name string, body any) error {
	asJSON := wantsJSON(r)
	out, err := marshal(name, body, asJSON)
	if err != nil {
		return err
	}
	h := w.Header()
	contentType := "text/xml; charset=utf-8"
	if asJSON {
		contentType = "application/json; charset=utf-8"
	}
	h.Set("Content-Type", contentType)
	h.Set("Content-Length", strconv.Itoa(len(out)))
	if h.Get("Cache-Control") == "" {
		h.Set("Cache-Control", "no-cache")
	}
	w.Write(out) // net/http drops the body of a HEAD
	return nil
}

// sendEmpty answers 200 with no body.
func sendEmpty(w http.ResponseWriter) {
	w.Header().Set("Content-Length", "0")
	w.WriteHeader(http.StatusOK)
}

// sendText answers with a status and a short plain message.
func sendText(w http.ResponseWriter, status int, message string) {
	// A handler may have set the length of a body it never sent.
	w.Header().Del("Content-Length")
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(status)
	io.WriteString(w, message)
}

var defaultAllowHeaders = strings.Join([]string{
	"Accept",
	"Accept-Language",
	"Authorization",
	"Content-Type",
	"Range",
	"X-Plex-Client-Capabilities",
	"X-Plex-Client-Identifier",
	"X-Plex-Client-Profile-Extra",
	"X-Plex-Client-Profile-Name",
	"X-Plex-Container-Size",
	"X-Plex-Container-Start",
	"X-Plex-Device",
	"X-Plex-Device-Name",
	"X-Plex-Device-Pixel-Ratio",
	"X-Plex-Device-Screen-Resolution",
	"X-Plex-Device-Vendor",
	"X-Plex-Drm",
	"X-Plex-Features",
	"X-Plex-Http-Pipeline",
	"X-Plex-Language",
	"X-Plex-Marketplace",
	"X-Plex-Model",
	"X-Plex-Platform",
	"X-Plex-Platform-Version",
	"X-Plex-Pms-Api-Version",
	"X-Plex-Product",
	"X-Plex-Provides",
	"X-Plex-Restriction-Profile",
	"X-Plex-Session-Id",
	"X-Plex-Session-Identifier",
	"X-Plex-Sync-Version",
	"X-Plex-Text-Format",
	"X-Plex-Token",
	"X-Plex-Username",
	"X-Plex-Version",
}, ", ")

func setCORSHeaders(w http.ResponseWriter, r *http.Request) {
	h := w.Header()
	if origin := r.Header.Get("Origin"); origin != "" {
		h.Set("Access-Control-Allow-Origin", origin)
		h.Set("Vary", "Origin")
	} else {
		h.Set("Access-Control-Allow-Origin", "*")
	}
	h.Set("Access-Control-Allow-Credentials", "true")
	h.Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, HEAD, OPTIONS")
	h.Set("Access-Control-Allow-Private-Network", "true")
	allow := strings.TrimSpace(strings.Join(r.Header.Values("Access-Control-Request-Headers"), ", "))
	if allow == "" {
		allow = defaultAllowHeaders
	}
	h.Set("Access-Control-Allow-Headers", allow)
	h.Set("Access-Control-Max-Age", "1209600")
	h.Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type, Date, "+
		"Location, X-Plex-Protocol, X-Plex-Container-Start, X-Plex-Container-Total-Size")
	h.Set("X-Plex-Protocol", "1.0")
}
