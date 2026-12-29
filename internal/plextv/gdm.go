package plextv

import (
	"bytes"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
)

// GDM ("G'Day Mate") is how Plex apps find a server on the LAN.
const (
	gdmGroup = "239.0.0.250"
	gdmPort  = 32414
)

// GDMOptions are what a discovery reply says about the server.
type GDMOptions struct {
	Name              string
	Port              int
	MachineIdentifier string
	Log               *slog.Logger
}

type gdmConn interface {
	ReadFromUDPAddrPort([]byte) (int, netip.AddrPort, error)
	WriteToUDPAddrPort([]byte, netip.AddrPort) (int, error)
	Close() error
}

// GDM answers discovery searches.
type GDM struct {
	options GDMOptions
	conn    gdmConn
	active  atomic.Bool
	done    sync.WaitGroup
}

// StartGDM listens for searches, multicast, broadcast or unicast, until Close.
func StartGDM(o GDMOptions) (*GDM, error) {
	conn, err := net.ListenMulticastUDP("udp4", nil, &net.UDPAddr{IP: net.ParseIP(gdmGroup), Port: gdmPort})
	if err != nil {
		o.Log.Warn("GDM multicast membership failed (broadcast still active)", "err", err)
		if conn, err = net.ListenUDP("udp4", &net.UDPAddr{Port: gdmPort}); err != nil {
			return nil, err
		}
	}
	o.Log.Info("GDM LAN discovery listening", "multicast", fmt.Sprintf("%s:%d", gdmGroup, gdmPort), "port", o.Port)
	return serveGDM(o, conn), nil
}

func serveGDM(o GDMOptions, conn gdmConn) *GDM {
	g := &GDM{options: o, conn: conn}
	g.active.Store(true)
	g.done.Go(g.serve)
	return g
}

// Active reports whether searches are being answered.
func (g *GDM) Active() bool { return g.active.Load() }

// Close stops answering and waits for that.
func (g *GDM) Close() {
	g.active.Store(false)
	g.conn.Close()
	g.done.Wait()
}

func (g *GDM) serve() {
	buf := make([]byte, 2048) // only the start of a search matters
	for {
		n, from, err := g.conn.ReadFromUDPAddrPort(buf)
		if err != nil {
			if !errors.Is(err, net.ErrClosed) && g.active.Swap(false) {
				g.options.Log.Warn("GDM socket error (LAN discovery disabled)", "err", err)
			}
			return
		}
		if !bytes.HasPrefix(buf[:n], []byte("M-SEARCH * HTTP/1.")) {
			continue
		}
		// Discovery is for the LAN. The reply is many times larger than the request, and the source address
		// of a datagram can be forged, so answering anybody would let it be aimed at a third party.
		if !config.IsPrivateIP(from.Addr().Unmap().String()) {
			continue
		}
		reply := fmt.Sprintf("HTTP/1.0 200 OK\r\nContent-Type: plex/media-server\r\nHost: %s\r\nName: %s\r\n"+
			"Port: %d\r\nResource-Identifier: %s\r\nUpdated-At: %d\r\nVersion: %s\r\n\r\n",
			gdmGroup, g.options.Name, g.options.Port, g.options.MachineIdentifier, time.Now().Unix(),
			config.ServerVersion)
		// Fails for a datagram claiming source port 0.
		if _, err := g.conn.WriteToUDPAddrPort([]byte(reply), from); err != nil {
			g.options.Log.Debug("Failed to send a GDM reply", "to", from.Addr(), "err", err)
		}
	}
}
