package plexapi

import (
	"io"
	"net/http"
	"time"
)

const eventKeepalive = 20 * time.Second

// events is the notification stream. There is nothing to notify, but clients hold it open.
func (a *API) events(w http.ResponseWriter, r *Request) error {
	// It stays open indefinitely, so withdrawn access has to be looked for.
	allowed := a.Auth.Watch(r.Token)
	if !allowed() {
		sendText(w, http.StatusUnauthorized, "Unauthorized")
		return nil
	}
	h := w.Header()
	h.Set("Content-Type", "text/event-stream")
	h.Set("Cache-Control", "no-cache")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	if r.Method == http.MethodHead {
		w.WriteHeader(http.StatusOK)
		return nil
	}

	control := http.NewResponseController(w)
	// The deadline is only for the write in hand: it drops a client which has stopped reading.
	send := func(event string) bool {
		control.SetWriteDeadline(time.Now().Add(a.EventKeepalive))
		if _, err := io.WriteString(w, event); err != nil || control.Flush() != nil {
			return false
		}
		control.SetWriteDeadline(time.Time{})
		return true
	}
	if !send("event: ping\ndata: {}\n\n") {
		return nil
	}
	ticker := time.NewTicker(a.EventKeepalive)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return nil
		case <-ticker.C:
		}
		if !allowed() || !send(": keepalive\n\n") {
			return nil
		}
	}
}
