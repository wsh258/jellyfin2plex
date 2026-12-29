package config

import (
	"net"
	"net/netip"
	"slices"
	"strings"
)

// LANIPs returns the addresses to advertise: those in advertiseIP (comma separated) if it names any,
// otherwise the IPv4 addresses of this host, those of virtual interfaces only if there are no others.
func LANIPs(advertiseIP string) []string {
	var result []string
	add := func(list []string, ip string) []string {
		if ip == "" || slices.Contains(list, ip) {
			return list
		}
		return append(list, ip)
	}
	for part := range strings.SplitSeq(advertiseIP, ",") {
		result = add(result, strings.TrimSpace(part))
	}
	if len(result) > 0 {
		return result
	}

	var preferred, secondary []string
	ifaces, err := net.Interfaces()
	if err != nil {
		return nil
	}
	for _, iface := range ifaces {
		// Interfaces which are down have no usable address.
		if iface.Flags&net.FlagUp == 0 || iface.Flags&net.FlagLoopback != 0 {
			continue
		}
		addrs, err := iface.Addrs()
		if err != nil {
			continue
		}
		virtual := isVirtual(iface.Name)
		for _, addr := range addrs {
			ipNet, ok := addr.(*net.IPNet)
			if !ok {
				continue
			}
			ip := ipNet.IP.To4()
			if ip == nil || ip.IsLoopback() || ip.IsLinkLocalUnicast() {
				continue
			}
			if virtual {
				secondary = add(secondary, ip.String())
			} else {
				preferred = add(preferred, ip.String())
			}
		}
	}
	if len(preferred) > 0 {
		return preferred
	}
	return secondary
}

func isVirtual(name string) bool {
	name = strings.ToLower(name)
	for _, mark := range []string{"docker", "br-", "veth", "vmnet", "virtualbox", "wsl", "loopback"} {
		if strings.Contains(name, mark) {
			return true
		}
	}
	return false
}

// IsPrivateIP reports whether an address is on the loopback or a private IPv4 network.
// Not 100.64.0.0/10: carrier-grade NAT puts other customers of the ISP in it.
func IsPrivateIP(raw string) bool {
	raw = strings.TrimPrefix(strings.TrimSpace(raw), "::ffff:")
	if raw == "localhost" || raw == "::1" {
		return true
	}
	ip, err := netip.ParseAddr(raw)
	return err == nil && ip.Is4() && (ip.IsPrivate() || ip.IsLoopback())
}
