// Command jellyfin2plex presents a Jellyfin server as a Plex Media Server.
package main

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const shutdownTimeout = 3 * time.Second

func main() {
	if len(os.Args) > 1 {
		if len(os.Args) != 2 || os.Args[1] != "healthcheck" {
			fmt.Fprintln(os.Stderr, "usage: jellyfin2plex [healthcheck]")
			os.Exit(2)
		}
		if err := healthcheck(config.PlexPort(os.Getenv)); err != nil {
			fmt.Fprintln(os.Stderr, logx.RedactText(err.Error()))
			os.Exit(1)
		}
		return
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Getenv, os.Stdout, nil); err != nil {
		fmt.Fprintln(os.Stderr, "Fatal startup error:", logx.RedactText(err.Error()))
		os.Exit(1)
	}
}

// run serves until ctx ends. ready, if not nil, is told the address listened on.
func run(ctx context.Context, getenv func(string) string, out io.Writer, ready func(net.Addr)) error {
	cfg, err := config.Load(getenv)
	if err != nil {
		return err
	}
	log := logx.New(out, cfg.LogLevel)
	log.Info("Starting jellyfin2plex", "serverName", cfg.PlexServerName, "jellyfinUrl", cfg.JellyfinURL,
		"plexPort", cfg.PlexPort, "adminPort", cfg.AdminPort, "enableGdm", cfg.EnableGDM)

	st, err := store.Open(cfg.DataDir, log)
	if err != nil {
		return err
	}

	listener, err := net.Listen("tcp4", ":"+strconv.Itoa(cfg.PlexPort))
	if err != nil {
		return err
	}
	server := &http.Server{
		Handler:           handler(st),
		ReadHeaderTimeout: 30 * time.Second,
		ReadTimeout:       60 * time.Second,
		IdleTimeout:       65 * time.Second,
		ErrorLog:          slog.NewLogLogger(log.Handler(), slog.LevelWarn),
	}
	log.Info("Plex server listening", "address", listener.Addr().String())
	if ready != nil {
		ready(listener.Addr())
	}

	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()
	select {
	case err = <-failed:
	case <-ctx.Done():
		log.Info("Shutting down")
		deadline, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		if server.Shutdown(deadline) != nil {
			server.Close()
		}
	}
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	return errors.Join(err, st.Close())
}

// flag is a boolean which Plex writes as 0 or 1 in XML.
type flag bool

func (f flag) MarshalXMLAttr(name xml.Name) (xml.Attr, error) {
	value := "0"
	if f {
		value = "1"
	}
	return xml.Attr{Name: name, Value: value}, nil
}

type identity struct {
	XMLName           xml.Name `xml:"MediaContainer" json:"-"`
	Size              int      `xml:"size,attr" json:"size"`
	APIVersion        string   `xml:"apiVersion,attr" json:"apiVersion"`
	Claimed           flag     `xml:"claimed,attr" json:"claimed"`
	MachineIdentifier string   `xml:"machineIdentifier,attr" json:"machineIdentifier"`
	Version           string   `xml:"version,attr" json:"version"`
}

// handler serves only /identity. internal/server replaces it.
func handler(st *store.Store) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /identity", func(w http.ResponseWriter, r *http.Request) {
		state := st.State()
		body := identity{
			APIVersion:        config.APIVersion,
			Claimed:           flag(state.Claimed()),
			MachineIdentifier: state.MachineIdentifier,
			Version:           config.ServerVersion,
		}
		w.Header().Set("Cache-Control", "no-cache")
		if strings.Contains(strings.ToLower(r.Header.Get("Accept")), "application/json") {
			w.Header().Set("Content-Type", "application/json; charset=utf-8")
			json.NewEncoder(w).Encode(map[string]identity{"MediaContainer": body})
			return
		}
		w.Header().Set("Content-Type", "text/xml; charset=utf-8")
		io.WriteString(w, xml.Header)
		xml.NewEncoder(w).Encode(body)
	})
	return mux
}

// healthcheck asks the running server for its identity. The image has no other means to.
func healthcheck(port int) error {
	client := &http.Client{Timeout: 4 * time.Second, Transport: &http.Transport{}} // no proxy
	res, err := client.Get("http://127.0.0.1:" + strconv.Itoa(port) + "/identity")
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return fmt.Errorf("HTTP %d", res.StatusCode)
	}
	return nil
}
