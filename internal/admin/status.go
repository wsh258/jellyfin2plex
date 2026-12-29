package admin

import (
	"context"
	"net/http"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

type statusReply struct {
	ServerName      string                 `json:"serverName"`
	PlexPort        int                    `json:"plexPort"`
	ASSSubtitleMode config.ASSSubtitleMode `json:"assSubtitleMode"`
	GDMActive       bool                   `json:"gdmActive"`
	RealCertLoaded  bool                   `json:"realCertLoaded"`
	Plex            plexStatus             `json:"plex"`
	Jellyfin        jellyfinStatus         `json:"jellyfin"`
	Sections        []store.Section        `json:"sections"`
	Sessions        []session              `json:"sessions"`
}

type plexStatus struct {
	plextv.Status
	LANAddresses []string `json:"lanAddresses"`
}

type jellyfinStatus struct {
	URL        string `json:"url"`
	ServerName string `json:"serverName,omitempty"`
	Version    string `json:"version,omitempty"`
	UserID     string `json:"userId,omitempty"`
	UserName   string `json:"userName"`
}

type session struct {
	Title      string `json:"title"`
	Product    string `json:"product"`
	Platform   string `json:"platform"`
	Mode       string `json:"mode"`
	State      string `json:"state"`
	PositionMs int64  `json:"positionMs"`
	DurationMs int64  `json:"durationMs"`
}

func (h *handler) status(w http.ResponseWriter, r *http.Request) {
	plex := h.Registrar.Status()
	plex.LastCSRError = logx.RedactText(plex.LastCSRError)
	reply := statusReply{
		ServerName:      h.Config.PlexServerName,
		PlexPort:        h.Config.PlexPort,
		ASSSubtitleMode: h.Config.ASSSubtitleMode,
		GDMActive:       h.GDMActive(),
		RealCertLoaded:  h.RealCert(),
		Plex:            plexStatus{plex, config.LANIPs(h.Config.AdvertiseIP)},
		Jellyfin:        h.jellyfinStatus(r.Context()),
		Sections:        h.Store.Sections(),
		Sessions:        []session{},
	}
	for _, a := range h.Sessions() {
		reply.Sessions = append(reply.Sessions,
			session{a.Title, a.Product, a.Platform, a.Mode, a.State, a.PositionMs, a.DurationMs})
	}
	send(w, http.StatusOK, reply)
}

// jellyfinStatus asks Jellyfin at most once a minute while it answers, and never waits long for it.
func (h *handler) jellyfinStatus(ctx context.Context) jellyfinStatus {
	ctx, cancel := context.WithTimeout(ctx, jellyfinTimeout)
	defer cancel()
	h.infoMu.Lock()
	defer h.infoMu.Unlock()
	if h.infoAt.IsZero() || time.Since(h.infoAt) >= jellyfinInfoTTL {
		info, err := h.Jellyfin.SystemInfo(ctx)
		if err == nil {
			h.info, h.infoAt = info, time.Now()
		} else {
			h.info, h.infoAt = jellyfin.SystemInfo{}, time.Time{}
		}
	}
	id, _ := h.Jellyfin.UserID(ctx) // shown as unknown
	return jellyfinStatus{
		URL:        logx.RedactText(h.Config.JellyfinURL), // which may hold a password
		ServerName: h.info.ServerName,
		Version:    h.info.Version,
		UserID:     id,
		UserName:   h.Config.JellyfinUsername,
	}
}
