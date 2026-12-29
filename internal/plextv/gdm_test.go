package plextv

import (
	"errors"
	"log/slog"
	"net"
	"net/netip"
	"strings"
	"testing"
	"time"
)

type datagram struct {
	text string
	from netip.AddrPort
}

// scriptedConn gives the datagrams in turn, then reports that it is closed.
type scriptedConn struct {
	in   []datagram
	sent []datagram
}

func (c *scriptedConn) ReadFromUDPAddrPort(b []byte) (int, netip.AddrPort, error) {
	if len(c.in) == 0 {
		return 0, netip.AddrPort{}, net.ErrClosed
	}
	d := c.in[0]
	c.in = c.in[1:]
	return copy(b, d.text), d.from, nil
}

func (c *scriptedConn) WriteToUDPAddrPort(b []byte, to netip.AddrPort) (int, error) {
	if to.Port() == 0 {
		return 0, errors.New("invalid argument")
	}
	c.sent = append(c.sent, datagram{string(b), to})
	return len(b), nil
}

func (c *scriptedConn) Close() error { return nil }

func TestGDMAnswersOnlyLANSearches(t *testing.T) {
	const search = "M-SEARCH * HTTP/1.1\r\n\r\n"
	at := func(address string) datagram { return datagram{search, netip.MustParseAddrPort(address)} }
	conn := &scriptedConn{in: []datagram{
		at("8.8.8.8:5000"), at("203.0.113.9:5000"), at("100.64.0.1:5000"), at("172.32.0.1:5000"),
		at("127.0.0.1:0"), // the failure to reply is ignored
		{"HELLO", netip.MustParseAddrPort("192.168.1.50:5000")},
		at("192.168.1.50:5000"),
	}}
	g := serveGDM(GDMOptions{Name: "Den", Port: 32400, MachineIdentifier: "m", Log: slog.New(slog.DiscardHandler)}, conn)
	g.done.Wait()
	if len(conn.sent) != 1 || conn.sent[0].from.String() != "192.168.1.50:5000" {
		t.Fatalf("sent %v", conn.sent)
	}
	for _, line := range []string{"HTTP/1.0 200 OK\r\n", "\r\nName: Den\r\n", "\r\nPort: 32400\r\n",
		"\r\nResource-Identifier: m\r\n"} {
		if !strings.Contains(conn.sent[0].text, line) {
			t.Errorf("no %q in %q", line, conn.sent[0].text)
		}
	}
}

func TestGDMOverASocket(t *testing.T) {
	conn, err := net.ListenUDP("udp4", &net.UDPAddr{IP: net.IPv4(127, 0, 0, 1)})
	if err != nil {
		t.Fatal(err)
	}
	g := serveGDM(GDMOptions{Name: "Den", Log: slog.New(slog.DiscardHandler)}, conn)
	defer g.Close()
	client, err := net.Dial("udp4", conn.LocalAddr().String())
	if err != nil {
		t.Fatal(err)
	}
	defer client.Close()
	client.SetDeadline(time.Now().Add(5 * time.Second))
	if _, err := client.Write([]byte("M-SEARCH * HTTP/1.1\r\n\r\n")); err != nil {
		t.Fatal(err)
	}
	reply := make([]byte, 1024)
	n, err := client.Read(reply)
	if err != nil || !strings.HasPrefix(string(reply[:n]), "HTTP/1.0 200 OK") {
		t.Fatal(err, string(reply[:n]))
	}
	g.Close()
	if g.Active() {
		t.Error("still active")
	}
}
