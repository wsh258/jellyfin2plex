// Package logx is log/slog with secrets redacted from messages and attribute values.
package logx

import (
	"context"
	"encoding"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"reflect"
	"strings"
)

const (
	maxDepth = 8
	omitted  = "[omitted]"
)

// New returns a logger writing redacted JSON lines to w.
func New(w io.Writer, level slog.Leveler) *slog.Logger {
	return slog.New(handler{slog.NewJSONHandler(w, &slog.HandlerOptions{Level: level})})
}

type unredacted struct{ value string }

// String hides the value from anything but this package's handler.
func (unredacted) String() string { return redacted }

// Unredacted marks a value the operator has to read in the log. Only for secrets this service has just
// generated.
func Unredacted(value string) any { return unredacted{value} }

type handler struct{ next slog.Handler }

func (h handler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h handler) Handle(ctx context.Context, r slog.Record) error {
	out := slog.NewRecord(r.Time, r.Level, RedactText(r.Message), r.PC)
	r.Attrs(func(a slog.Attr) bool {
		out.AddAttrs(redactAttr(a, 0))
		return true
	})
	return h.next.Handle(ctx, out)
}

func (h handler) WithAttrs(attrs []slog.Attr) slog.Handler {
	safe := make([]slog.Attr, len(attrs))
	for i, a := range attrs {
		safe[i] = redactAttr(a, 0)
	}
	return handler{h.next.WithAttrs(safe)}
}

func (h handler) WithGroup(name string) slog.Handler {
	return handler{h.next.WithGroup(name)}
}

func redactAttr(a slog.Attr, depth int) slog.Attr {
	v := a.Value.Resolve()
	secret := isSecretName(a.Key)
	switch v.Kind() {
	case slog.KindString:
		if secret && v.String() != "" {
			return slog.String(a.Key, redacted)
		}
		return slog.String(a.Key, RedactText(v.String()))
	case slog.KindGroup:
		if secret || depth >= maxDepth {
			return slog.String(a.Key, redacted)
		}
		group := v.Group()
		safe := make([]slog.Attr, len(group))
		for i, member := range group {
			safe[i] = redactAttr(member, depth+1)
		}
		return slog.Attr{Key: a.Key, Value: slog.GroupValue(safe...)}
	case slog.KindAny:
		w := walker{seen: map[visit]bool{}}
		return slog.Any(a.Key, w.field(a.Key, v.Any(), depth))
	}
	return slog.Attr{Key: a.Key, Value: v}
}

// visit identifies a value on the current path, to stop at cycles.
type visit struct {
	ptr uintptr
	typ reflect.Type
}

type walker struct{ seen map[visit]bool }

// field is the redacted copy of a value held under a name.
func (w walker) field(name string, value any, depth int) any {
	if u, ok := value.(unredacted); ok {
		return u.value
	}
	if isSecretName(name) && holdsSecret(value) {
		return redacted
	}
	return w.value(value, depth)
}

// holdsSecret is false for values such as a boolean "hasToken", which are worth keeping.
func holdsSecret(value any) bool {
	v := reflect.ValueOf(value)
	switch v.Kind() {
	case reflect.Invalid:
		return false
	case reflect.String:
		return v.Len() > 0
	case reflect.Pointer, reflect.Map, reflect.Slice, reflect.Interface:
		return !v.IsNil()
	case reflect.Struct, reflect.Array:
		return true
	}
	return false
}

// value is a redacted copy made of maps, slices, strings and other plain values.
func (w walker) value(value any, depth int) any {
	rv := reflect.ValueOf(value)
	if !rv.IsValid() || (rv.Kind() == reflect.Pointer && rv.IsNil()) {
		return nil
	}
	switch v := value.(type) {
	case unredacted:
		return v.value
	case error:
		return RedactText(v.Error())
	case url.URL:
		return RedactText(v.String())
	case encoding.TextMarshaler:
		text, err := v.MarshalText()
		if err != nil {
			return omitted
		}
		return RedactText(string(text))
	case fmt.Stringer:
		return RedactText(v.String())
	}

	switch rv.Kind() {
	case reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
		reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr,
		reflect.Float32, reflect.Float64:
		return value
	case reflect.String:
		return RedactText(rv.String())
	case reflect.Slice, reflect.Array:
		if rv.Type().Elem().Kind() == reflect.Uint8 {
			return fmt.Sprintf("[%d bytes]", rv.Len())
		}
	case reflect.Pointer, reflect.Map, reflect.Struct:
	default:
		return omitted
	}

	if depth >= maxDepth {
		return omitted
	}
	if k := rv.Kind(); k == reflect.Pointer || k == reflect.Map || k == reflect.Slice {
		at := visit{rv.Pointer(), rv.Type()}
		if w.seen[at] {
			return omitted
		}
		w.seen[at] = true
		defer delete(w.seen, at)
	}

	switch rv.Kind() {
	case reflect.Pointer:
		return w.value(rv.Elem().Interface(), depth+1)
	case reflect.Map:
		out := make(map[string]any, rv.Len())
		for iter := rv.MapRange(); iter.Next(); {
			name := fmt.Sprint(iter.Key().Interface())
			out[RedactText(name)] = w.field(name, iter.Value().Interface(), depth+1)
		}
		return out
	case reflect.Struct:
		out := map[string]any{}
		for i := range rv.NumField() {
			f := rv.Type().Field(i)
			if !f.IsExported() {
				continue
			}
			name, _, _ := strings.Cut(f.Tag.Get("json"), ",")
			if name == "" || name == "-" {
				name = f.Name
			}
			// The field is secret if either of its names says so.
			key := name
			if isSecretName(f.Name) {
				key = f.Name
			}
			out[name] = w.field(key, rv.Field(i).Interface(), depth+1)
		}
		return out
	default:
		out := make([]any, rv.Len())
		for i := range out {
			out[i] = w.value(rv.Index(i).Interface(), depth+1)
		}
		return out
	}
}
