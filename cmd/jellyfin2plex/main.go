// Command jellyfin2plex presents a Jellyfin server as a Plex Media Server.
package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/admin"
	"github.com/sam-truscott/jellyfin2plex/internal/auth"
	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/logx"
	"github.com/sam-truscott/jellyfin2plex/internal/playback"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/plextv"
	"github.com/sam-truscott/jellyfin2plex/internal/server"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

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

	jf := jellyfin.New(cfg.JellyfinURL, cfg.JellyfinAPIKey, cfg.JellyfinUsername, log)
	lib := library.New(jf, st, log)
	lib.Connect(ctx)

	state := st.State()
	var (
		srv    *server.Server
		access *auth.Access
	)
	registrar := plextv.New(plextv.Options{
		Config: cfg, Store: st, Log: log,
		Libraries:      lib,
		SetCertificate: func(certPEM, keyPEM string) error { return srv.SetCertificate(certPEM, keyPEM) },
		Unclaimed:      func() { access.Reset() },
	})
	access = auth.New(st, registrar, log)
	play := playback.New(playback.Options{Store: st, Jellyfin: jf, Library: lib, Log: log, Watch: access.Watch,
		ASSSidecar: func() bool { return cfg.ASSSubtitleMode == config.ASSSidecar }})
	defer play.Close()
	api := plexapi.New(plexapi.Options{Config: cfg, Store: st, Log: log, Auth: access,
		Sections:   func(ctx context.Context) ([]store.Section, error) { return lib.Refresh(ctx, false) },
		Transcodes: play.Transcodes})
	lib.Register(api)
	play.Register(api)
	srv, err = server.New(server.Options{
		Handler:      api,
		Log:          log,
		CertPEM:      state.Certificate.CertPEM,
		KeyPEM:       state.Certificate.KeyPEM,
		FallbackName: state.Certificate.Subject,
	})
	if err != nil {
		return err
	}
	// Before anything is served, so that a port in use or an unusable token ends the start.
	var (
		adminToken    string
		adminListener net.Listener
	)
	if cfg.AdminPort != 0 {
		if adminToken, err = admin.ResolveToken(cfg.DataDir, cfg.AdminToken, log); err != nil {
			return err
		}
		if adminListener, err = net.Listen("tcp4", ":"+strconv.Itoa(cfg.AdminPort)); err != nil {
			return fmt.Errorf("admin page: %w", err)
		}
		defer adminListener.Close()
	}
	listener, err := net.Listen("tcp4", ":"+strconv.Itoa(cfg.PlexPort))
	if err != nil {
		return err
	}
	log.Info("Plex HTTP and HTTPS server listening", "address", listener.Addr().String(),
		"realCert", srv.HasRealCert())
	if ready != nil {
		ready(listener.Addr())
	}

	failed := make(chan error, 2) // one for each server
	go func() { failed <- srv.Serve(listener) }()
	registrar.Start() // once srv can be given a certificate
	var gdm *plextv.GDM
	if cfg.EnableGDM {
		gdm, err = plextv.StartGDM(plextv.GDMOptions{Name: cfg.PlexServerName,
			Port: cmp.Or(cfg.AdvertisePort, cfg.PlexPort), MachineIdentifier: state.MachineIdentifier, Log: log})
		if err != nil {
			log.Warn("GDM LAN discovery is unavailable", "err", err)
		} else {
			defer gdm.Close()
		}
	}
	if adminListener != nil {
		adminServer := admin.NewServer(admin.New(admin.Options{
			Token: adminToken, Config: cfg, Log: log, Store: st, Registrar: registrar, Jellyfin: jf,
			Sessions:  play.Sessions.List,
			GDMActive: func() bool { return gdm != nil && gdm.Active() },
			RealCert:  srv.HasRealCert,
		}))
		defer adminServer.Close()
		go func() { failed <- adminServer.Serve(admin.Limit(adminListener)) }()
		log.Info("Admin page listening", "address", adminListener.Addr().String())
	}
	select {
	case err = <-failed:
	case <-ctx.Done():
		log.Info("Shutting down")
	}
	srv.Close()
	registrar.Close()
	if errors.Is(err, http.ErrServerClosed) {
		err = nil
	}
	return errors.Join(err, st.Close())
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
