package plexapi

import (
	"cmp"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/config"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const (
	transcoderVideoBitrates    = "64,96,208,320,720,1500,2000,3000,4000,8000,10000,12000,20000"
	transcoderVideoQualities   = "0,1,2,3,4,5,6,7,8,9,10,11,12"
	transcoderVideoResolutions = "128,128,160,240,320,480,768,720,720,1080,1080,1080,1080"
)

var clientProfileNames = []string{
	"Android", "Chrome", "Chromecast", "Firefox", "Generic", "HTML TV App", "Konvergo", "Microsoft Edge",
	"PlayStation 3 App", "PlayStation 4 App", "Plex Desktop", "Plexamp", "Roku", "Safari", "Samsung",
	"Samsung Tizen", "Universal Mobile", "Universal TV", "Web", "Windows", "Xbox One", "iOS", "tvOS",
}

var rootDirectories = []string{
	"actions", "activities", "butler", "channels", "clients", "devices", "diagnostics", "hubs", "library",
	"livetv", "media", "neighborhood", "playQueues", "playlists", "resources", "search", "server", "servers",
	"statistics", "system", "transcode", "updater", "user",
}

func (a *API) serverRoutes() {
	a.HandlePublic(`/identity`, a.identity, "*")
	a.Handle(`/`, a.root)
	a.Handle(`/media/providers`, a.providers)
	a.Handle(`/servers`, a.servers)
	a.Handle(`/myplex/account`, a.myPlexAccount)
	a.Handle(`/:/prefs`, a.prefs)
	a.Handle(`/clients/profiles`, a.clientProfiles)
	a.Handle(`/accounts(?:/[0-9]+)?`, a.accounts)
	a.Handle(`/devices(?:/[^/]+)?`, a.devices)
	a.Handle(`/:/eventsource/notifications`, a.events)

	// Endpoints which clients probe and for which there is nothing to say.
	nothing := func(w http.ResponseWriter, r *Request) error { return Send(w, r.Request, Container{}) }
	a.Handle(`/activities|/butler|/updater/status|/status/sessions/history/all|/clients`, nothing)
	a.Handle(`(?:/diagnostics|/transcode/sessions|/statistics|/system|/service/).*`, nothing)
	a.Handle(`/library/metadata/[^/]+/userState`, nothing)
	a.Handle(`/sync`, func(w http.ResponseWriter, r *Request) error {
		return Send(w, r.Request, Container{Content: "plugins"})
	})
	a.Handle(`/:/rate|/actions/removeFromContinueWatching|/myplex/refreshReachability`,
		func(w http.ResponseWriter, r *Request) error {
			sendEmpty(w)
			return nil
		})
	a.Handle(`/:/websockets/notifications`, func(w http.ResponseWriter, r *Request) error {
		sendText(w, http.StatusNotFound, "404")
		return nil
	})
}

func (a *API) advertisedPort() int { return cmp.Or(a.Config.AdvertisePort, a.Config.PlexPort) }

func (a *API) identity(w http.ResponseWriter, r *Request) error {
	state := a.Store.State()
	return Send(w, r.Request, identity{
		APIVersion:        config.APIVersion,
		Claimed:           Flag(state.Claimed()),
		MachineIdentifier: state.MachineIdentifier,
		Version:           config.ServerVersion,
	})
}

func myPlexStates(claimed bool) (mapping, signIn string) {
	if claimed {
		return "mapped", "ok"
	}
	return "unknown", "none"
}

func (a *API) serverAttributes() serverAttributes {
	state := a.Store.State()
	claimed := state.Claimed()
	mapping, signIn := myPlexStates(claimed)
	return serverAttributes{
		APIVersion:                    config.APIVersion,
		Certificate:                   state.Certificate.Hash != "",
		CountryCode:                   "chn",
		EventStream:                   true,
		FriendlyName:                  a.Config.PlexServerName,
		MachineIdentifier:             state.MachineIdentifier,
		MyPlex:                        Flag(claimed),
		MyPlexMappingState:            mapping,
		MyPlexSigninState:             signIn,
		MyPlexUsername:                state.Account.OwnerUsername,
		Platform:                      "Linux",
		PlatformVersion:               config.Arch(),
		ReadOnlyLibraries:             true,
		StreamingBrainABRVersion:      3,
		StreamingBrainVersion:         2,
		TranscoderActiveVideoSessions: a.Transcodes(),
		TranscoderAudio:               true,
		TranscoderSubtitles:           true,
		TranscoderVideo:               true,
		TranscoderVideoBitrates:       transcoderVideoBitrates,
		TranscoderVideoQualities:      transcoderVideoQualities,
		TranscoderVideoResolutions:    transcoderVideoResolutions,
		UpdatedAt:                     time.Now().Unix(),
		Version:                       config.ServerVersion,
	}
}

func (a *API) root(w http.ResponseWriter, r *Request) error {
	body := root{
		Size:             len(rootDirectories),
		serverAttributes: a.serverAttributes(),
		HubSearch:        true,
		MediaProviders:   true,
		TranscoderPhoto:  true,
	}
	for _, key := range rootDirectories {
		body.Directory = append(body.Directory, rootDirectory{Count: 1, Key: key, Title: key})
	}
	return Send(w, r.Request, body)
}

func sectionPivots(section store.Section) []pivot {
	id := strconv.Itoa(section.ID)
	kind := "1"
	if section.Type == store.Show {
		kind = "2"
	}
	return []pivot{
		{"recommended", "/hubs/sections/" + id, "hub", "Recommended", "content.discover", "star"},
		{"library", "/library/sections/" + id + "/all?type=" + kind, "list", "Library", "content.library", "library"},
		{"categories", "/library/sections/" + id + "/categories", "list", "Categories", "content.categories", "stack"},
	}
}

func (a *API) providers(w http.ResponseWriter, r *Request) error {
	now := time.Now().Unix()
	directories := []providerDirectory{{HubKey: "/hubs", Title: "Home"}}
	sections, err := a.Sections(r.Context())
	if err != nil {
		return err
	}
	for _, section := range sections {
		id := strconv.Itoa(section.ID)
		agent, scanner := "tv.plex.agents.movie", "Plex Movie"
		if section.Type == store.Show {
			agent, scanner = "tv.plex.agents.series", "Plex TV Series"
		}
		directories = append(directories, providerDirectory{
			Agent:      agent,
			Language:   "en-US",
			Refreshing: new(Flag(false)),
			Scanner:    scanner,
			UUID:       section.UUID,
			ID:         id,
			Key:        "/library/sections/" + id,
			HubKey:     "/hubs/sections/" + id,
			Type:       string(section.Type),
			Title:      section.Title,
			UpdatedAt:  now,
			ScannedAt:  now,
			Pivot:      sectionPivots(section),
		})
	}
	return Send(w, r.Request, providers{
		Size:             1,
		serverAttributes: a.serverAttributes(),
		MediaProvider: []mediaProvider{{
			Identifier: LibraryIdentifier,
			Title:      "Library",
			Types:      "video",
			Protocols:  "stream",
			Feature: []feature{
				{Key: "/library/sections", Type: "content", Directory: directories},
				{Key: "/hubs/search", Type: "search"},
				{Key: "/library/metadata", Type: "metadata"},
				{Key: "/:/rate", Type: "rate"},
				{Key: "/photo/:/transcode", Type: "imagetranscoder"},
				{Key: "/hubs/promoted", Type: "promoted"},
				{Key: "/hubs/continueWatching", Type: "continuewatching"},
				{Key: "/actions", Type: "actions", Action: []action{
					{ID: "removeFromContinueWatching", Key: "/actions/removeFromContinueWatching"},
				}},
				{Flavor: "universal", Key: "/playlists", Type: "playlist"},
				{Flavor: "universal", Key: "/playQueues", Type: "playqueue"},
				{Key: "/library/collections", Type: "collection"},
				// Plex Web reports no progress unless told where to send it.
				{Key: "/:/timeline", ScrobbleKey: "/:/scrobble", Type: "timeline", UnscrobbleKey: "/:/unscrobble"},
			},
		}},
	})
}

func (a *API) servers(w http.ResponseWriter, r *Request) error {
	host, _, _ := strings.Cut(cmp.Or(r.Host, "127.0.0.1"), ":")
	return Send(w, r.Request, servers{Size: 1, Server: []serverEntry{{
		Name:              a.Config.PlexServerName,
		Host:              host,
		Address:           host,
		Port:              a.advertisedPort(),
		MachineIdentifier: a.Store.State().MachineIdentifier,
		Version:           config.ServerVersion,
	}}})
}

func (a *API) myPlexAccount(w http.ResponseWriter, r *Request) error {
	state := a.Store.State()
	mapping, signIn := myPlexStates(state.Claimed())
	token := ""
	if state.Claimed() {
		token = "redacted"
	}
	private := "127.0.0.1"
	if ips := config.LANIPs(a.Config.AdvertiseIP); len(ips) > 0 {
		private = ips[0]
	}
	return SendElement(w, r.Request, "MyPlex", myPlex{
		AuthToken:         token,
		Username:          state.Account.OwnerUsername,
		MappingState:      mapping,
		SignInState:       signIn,
		PublicPort:        a.advertisedPort(),
		PrivateAddress:    private,
		PrivatePort:       a.Config.PlexPort,
		SubscriptionState: "Inactive",
	})
}

func (a *API) prefs(w http.ResponseWriter, r *Request) error {
	if r.Method == http.MethodPut {
		sendEmpty(w) // settings cannot be changed
		return nil
	}
	state := a.Store.State()
	v := func(of any) value { return value{of} }
	port := a.advertisedPort()
	list := []setting{
		{ID: "FriendlyName", Label: "Friendly name",
			Summary: "This name will be used to identify this media server to other computers on your network.",
			Type:    "text", Default: v(""), Value: v(a.Config.PlexServerName), Group: "general"},
		{ID: "OnDeckWindow", Label: "Weeks to consider for Continue Watching",
			Summary: "Movies not watched in this many weeks leave Continue Watching.",
			Type:    "int", Default: v(16), Value: v(16), Advanced: true, Group: "library"},
		{ID: "OnDeckLimit", Label: "Maximum number of Continue Watching items which will appear.",
			Summary: "Limits the number of shows which will appear in Continue Watching.",
			Type:    "int", Default: v(40), Value: v(40), Advanced: true, Group: "library"},
		{ID: "OnDeckIncludePremieres", Label: "Include season premieres in Continue Watching",
			Summary: "Unfinished series, including season premieres, remain eligible regardless of age.",
			Type:    "bool", Default: v(true), Value: v(true), Advanced: true, Group: "library"},
		{ID: "MachineIdentifier", Type: "text", Default: v(""), Value: v(state.MachineIdentifier), Hidden: true},
		{ID: "PublishServerOnPlexOnlineKey", Label: "Publish server on Plex Online",
			Type: "bool", Default: v(false), Value: v(state.Claimed()), Group: "network"},
		{ID: "ManualPortMappingMode", Label: "Manually specify public port",
			Type: "bool", Default: v(false), Value: v(false), Group: "network"},
		{ID: "ManualPortMappingPort", Type: "int", Default: v(32400), Value: v(port), Hidden: true},
		{ID: "secureConnections", Label: "Secure connections", Type: "int", Default: v(1), Value: v(1),
			Advanced: true, Group: "network", EnumValues: "1:Preferred|0:Required"},
		{ID: "customConnections", Label: "Custom server access URLs", Type: "text", Default: v(""), Value: v(""),
			Advanced: true, Group: "network"},
		{ID: "WanPerStreamMaxUploadRate", Label: "Limit remote stream bitrate", Type: "int", Default: v(0),
			Value: v(0), Group: "network"},
		// The real directory is a server path, which clients have no use for.
		{ID: "TranscoderTempDirectory", Label: "Transcoder temporary directory", Type: "text", Default: v(""),
			Value: v(""), Advanced: true, Group: "transcoder"},
		{ID: "HardwareAcceleratedCodecs", Label: "Use hardware acceleration when available", Type: "bool",
			Default: v(true), Value: v(false), Group: "transcoder"},
		{ID: "TranscodeCountLimit", Label: "Maximum simultaneous video transcode", Type: "int", Default: v(0),
			Value: v(0), Advanced: true, Group: "transcoder"},
		{ID: "sendCrashReports", Label: "Send crash reports to Plex", Type: "bool", Default: v(false),
			Value: v(false), Group: "general"},
		{ID: "logDebug", Label: "Enable Plex Media Server debug logging", Type: "bool", Default: v(false),
			Value: v(a.Config.LogLevel == slog.LevelDebug), Group: "general"},
	}
	return Send(w, r.Request, settings{Size: len(list), Setting: list})
}

func (a *API) clientProfiles(w http.ResponseWriter, r *Request) error {
	body := profiles{Size: len(clientProfileNames)}
	for _, name := range clientProfileNames {
		body.Profile = append(body.Profile, profile{Key: name, Title: name})
	}
	return Send(w, r.Request, body)
}

func (a *API) accounts(w http.ResponseWriter, r *Request) error {
	state := a.Store.State()
	return Send(w, r.Request, accounts{
		Size:       1,
		Identifier: "com.plexapp.system.accounts",
		Account: []account{{
			ID:                      1,
			Key:                     "/accounts/1",
			Name:                    cmp.Or(state.Account.OwnerUsername, "owner"),
			DefaultAudioLanguage:    "zh",
			AutoSelectAudio:         true,
			DefaultSubtitleLanguage: "zh",
			SubtitleMode:            1,
			Thumb:                   state.Account.OwnerThumb,
		}},
	})
}

func (a *API) devices(w http.ResponseWriter, r *Request) error {
	return Send(w, r.Request, devices{Size: 1, Device: []device{{
		ID:               1,
		Name:             a.Config.PlexServerName,
		Platform:         "Linux",
		ClientIdentifier: a.Store.State().MachineIdentifier,
		CreatedAt:        time.Now().Unix(),
	}}})
}
