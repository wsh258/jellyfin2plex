package jellyfin

// The parts of Jellyfin's answers which are used. A pointer marks a number whose absence matters.

// SystemInfo describes the Jellyfin server.
type SystemInfo struct {
	ServerName string
	Version    string
}

// User is a Jellyfin account.
type User struct {
	ID     string `json:"Id"`
	Name   string
	Policy struct{ IsAdministrator bool }
}

// Stream is a track of a media file.
type Stream struct {
	Codec             string
	Language          string
	Title             string
	DisplayTitle      string
	Type              string
	Index             int
	IsDefault         bool
	IsForced          bool
	IsExternal        bool
	IsHearingImpaired bool
	BitRate           int
	BitDepth          *int
	Width             int
	Height            int
	AverageFrameRate  *float64
	RealFrameRate     *float64
	Profile           string
	Level             *float64
	Channels          *int
	ChannelLayout     *string
	SampleRate        *int
	VideoRangeType    string
	RefFrames         *int
}

// MediaSource is a playable version of an item. Path is a server path, never to be shown to a client.
type MediaSource struct {
	ID           string `json:"Id"`
	Path         string
	Container    string
	Size         int64
	Bitrate      *int
	RunTimeTicks int64
	MediaStreams []Stream
}

// Person is one of the cast or crew.
type Person struct {
	ID   string `json:"Id"`
	Name string
	Role string
	Type string
}

// UserData is what the user has done with an item.
type UserData struct {
	PlaybackPositionTicks int64
	PlayCount             int
	Played                bool
	LastPlayedDate        string
	UnplayedItemCount     *int
}

// Item is anything in a library: a film, series, season, episode, folder or genre.
type Item struct {
	ID                 string `json:"Id"`
	Name               string
	OriginalTitle      string
	SortName           string
	Type               string
	CollectionType     string
	ParentID           string `json:"ParentId"`
	SeriesID           string `json:"SeriesId"`
	SeriesName         string
	SeasonID           string `json:"SeasonId"`
	SeasonName         string
	IndexNumber        *int
	ParentIndexNumber  *int
	Overview           string
	Taglines           []string
	Genres             []string
	ProductionYear     int
	PremiereDate       string
	DateCreated        string
	OfficialRating     string
	CommunityRating    float64
	RunTimeTicks       int64
	Container          string
	Path               string
	ProviderIDs        map[string]string `json:"ProviderIds"`
	MediaSources       []MediaSource
	MediaStreams       []Stream
	People             []Person
	Studios            []struct{ Name string }
	ImageTags          map[string]string
	BackdropImageTags  []string
	ChildCount         *int
	RecursiveItemCount *int
	UserData           UserData
}

// Items is a page of items.
type Items struct {
	Items            []Item
	TotalRecordCount *int
}
