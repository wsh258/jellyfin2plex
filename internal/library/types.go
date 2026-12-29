package library

import (
	"encoding/xml"

	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

// MediaList is a MediaContainer of items or hubs.
type MediaList struct {
	Size                int           `xml:"size,attr" json:"size"`
	TotalSize           *int          `xml:"totalSize,attr,omitempty" json:"totalSize,omitempty"`
	Offset              *int          `xml:"offset,attr,omitempty" json:"offset,omitempty"`
	AllowSync           *plexapi.Flag `xml:"allowSync,attr,omitempty" json:"allowSync,omitempty"`
	Identifier          string        `xml:"identifier,attr,omitempty" json:"identifier,omitempty"`
	Key                 string        `xml:"key,attr,omitempty" json:"key,omitempty"`
	LibrarySectionID    int           `xml:"librarySectionID,attr,omitempty" json:"librarySectionID,omitempty"`
	LibrarySectionTitle string        `xml:"librarySectionTitle,attr,omitempty" json:"librarySectionTitle,omitempty"`
	LibrarySectionUUID  string        `xml:"librarySectionUUID,attr,omitempty" json:"librarySectionUUID,omitempty"`
	Title1              string        `xml:"title1,attr,omitempty" json:"title1,omitempty"`
	ViewGroup           string        `xml:"viewGroup,attr,omitempty" json:"viewGroup,omitempty"`
	ParentIndex         *int          `xml:"parentIndex,attr,omitempty" json:"parentIndex,omitempty"`
	ParentTitle         string        `xml:"parentTitle,attr,omitempty" json:"parentTitle,omitempty"`
	Metadata            []Metadata    `xml:"Metadata" json:"Metadata,omitzero"`
	Hub                 []Hub         `xml:"Hub" json:"Hub,omitzero"`
}

// Hub is a titled row of items.
type Hub struct {
	HubKey        string       `xml:"hubKey,attr,omitempty" json:"hubKey,omitempty"`
	Key           string       `xml:"key,attr,omitempty" json:"key,omitempty"`
	Title         string       `xml:"title,attr" json:"title"`
	Type          string       `xml:"type,attr" json:"type"`
	HubIdentifier string       `xml:"hubIdentifier,attr" json:"hubIdentifier"`
	Context       string       `xml:"context,attr,omitempty" json:"context,omitempty"`
	Size          int          `xml:"size,attr" json:"size"`
	More          plexapi.Flag `xml:"more,attr" json:"more"`
	Style         string       `xml:"style,attr,omitempty" json:"style,omitempty"`
	Promoted      plexapi.Flag `xml:"promoted,attr,omitempty" json:"promoted,omitempty"`
	Metadata      []Metadata   `xml:"Metadata" json:"Metadata,omitzero"`
}

// Metadata is a film, show, season or episode.
type Metadata struct {
	XMLName               xml.Name `json:"-"`
	RatingKey             string   `xml:"ratingKey,attr" json:"ratingKey"`
	Key                   string   `xml:"key,attr" json:"key"`
	GUID                  string   `xml:"guid,attr" json:"guid"`
	Type                  string   `xml:"type,attr" json:"type"`
	Title                 string   `xml:"title,attr" json:"title"`
	OriginalTitle         string   `xml:"originalTitle,attr,omitempty" json:"originalTitle,omitempty"`
	TitleSort             string   `xml:"titleSort,attr,omitempty" json:"titleSort,omitempty"`
	Summary               string   `xml:"summary,attr" json:"summary"`
	Tagline               string   `xml:"tagline,attr,omitempty" json:"tagline,omitempty"`
	ContentRating         string   `xml:"contentRating,attr,omitempty" json:"contentRating,omitempty"`
	AudienceRating        float64  `xml:"audienceRating,attr,omitempty" json:"audienceRating,omitempty"`
	Rating                float64  `xml:"rating,attr,omitempty" json:"rating,omitempty"`
	Year                  int      `xml:"year,attr,omitempty" json:"year,omitempty"`
	OriginallyAvailableAt string   `xml:"originallyAvailableAt,attr,omitempty" json:"originallyAvailableAt,omitempty"`
	Duration              int64    `xml:"duration,attr,omitempty" json:"duration,omitempty"`
	ViewOffset            int64    `xml:"viewOffset,attr,omitempty" json:"viewOffset,omitempty"`
	ViewCount             int      `xml:"viewCount,attr,omitempty" json:"viewCount,omitempty"`
	LastViewedAt          *int64   `xml:"lastViewedAt,attr,omitempty" json:"lastViewedAt,omitempty"`
	AddedAt               int64    `xml:"addedAt,attr" json:"addedAt"`
	UpdatedAt             int64    `xml:"updatedAt,attr" json:"updatedAt"`
	Studio                string   `xml:"studio,attr,omitempty" json:"studio,omitempty"`
	PlayQueueItemID       int      `xml:"playQueueItemID,attr,omitempty" json:"playQueueItemID,omitempty"`

	LibrarySectionID    int    `xml:"librarySectionID,attr,omitempty" json:"librarySectionID,omitempty"`
	LibrarySectionKey   string `xml:"librarySectionKey,attr,omitempty" json:"librarySectionKey,omitempty"`
	LibrarySectionTitle string `xml:"librarySectionTitle,attr,omitempty" json:"librarySectionTitle,omitempty"`
	Thumb               string `xml:"thumb,attr,omitempty" json:"thumb,omitempty"`
	Art                 string `xml:"art,attr,omitempty" json:"art,omitempty"`

	Index                *int   `xml:"index,attr,omitempty" json:"index,omitempty"`
	ParentIndex          *int   `xml:"parentIndex,attr,omitempty" json:"parentIndex,omitempty"`
	LeafCount            *int   `xml:"leafCount,attr,omitempty" json:"leafCount,omitempty"`
	ViewedLeafCount      *int   `xml:"viewedLeafCount,attr,omitempty" json:"viewedLeafCount,omitempty"`
	ChildCount           *int   `xml:"childCount,attr,omitempty" json:"childCount,omitempty"`
	ParentRatingKey      string `xml:"parentRatingKey,attr,omitempty" json:"parentRatingKey,omitempty"`
	ParentKey            string `xml:"parentKey,attr,omitempty" json:"parentKey,omitempty"`
	ParentTitle          string `xml:"parentTitle,attr,omitempty" json:"parentTitle,omitempty"`
	ParentThumb          string `xml:"parentThumb,attr,omitempty" json:"parentThumb,omitempty"`
	ParentArt            string `xml:"parentArt,attr,omitempty" json:"parentArt,omitempty"`
	GrandparentRatingKey string `xml:"grandparentRatingKey,attr,omitempty" json:"grandparentRatingKey,omitempty"`
	GrandparentKey       string `xml:"grandparentKey,attr,omitempty" json:"grandparentKey,omitempty"`
	GrandparentTitle     string `xml:"grandparentTitle,attr,omitempty" json:"grandparentTitle,omitempty"`
	GrandparentThumb     string `xml:"grandparentThumb,attr,omitempty" json:"grandparentThumb,omitempty"`
	GrandparentArt       string `xml:"grandparentArt,attr,omitempty" json:"grandparentArt,omitempty"`

	Media    []Media `xml:"Media" json:"Media,omitzero"`
	GUIDs    []GUID  `xml:"Guid" json:"Guid,omitzero"`
	Genre    []Genre `xml:"Genre" json:"Genre,omitzero"`
	Director []Tag   `xml:"Director" json:"Director,omitzero"`
	Writer   []Tag   `xml:"Writer" json:"Writer,omitzero"`
	Role     []Role  `xml:"Role" json:"Role,omitzero"`
	Image    []Image `xml:"Image" json:"Image,omitzero"`
	OnDeck   *OnDeck `xml:"OnDeck,omitempty" json:"OnDeck,omitempty"`
	Children *Nested `xml:"Children,omitempty" json:"Children,omitempty"`
}

// OnDeck holds the next episode of a show.
type OnDeck struct {
	Metadata []Metadata `xml:"Metadata" json:"Metadata"`
}

// Nested holds the children of an item within it.
type Nested struct {
	Size     int        `xml:"size,attr" json:"size"`
	Metadata []Metadata `xml:"Metadata" json:"Metadata"`
}

// GUID names an item in an outside database.
type GUID struct {
	ID string `xml:"id,attr" json:"id"`
}

// Genre is a genre of an item.
type Genre struct {
	ID     int    `xml:"id,attr" json:"id"`
	Filter string `xml:"filter,attr" json:"filter"`
	Tag    string `xml:"tag,attr" json:"tag"`
}

// Tag is a director or writer.
type Tag struct {
	ID  int    `xml:"id,attr" json:"id"`
	Tag string `xml:"tag,attr" json:"tag"`
}

// Role is an actor's part.
type Role struct {
	ID    int    `xml:"id,attr" json:"id"`
	Tag   string `xml:"tag,attr" json:"tag"`
	Role  string `xml:"role,attr,omitempty" json:"role,omitempty"`
	Thumb string `xml:"thumb,attr,omitempty" json:"thumb,omitempty"`
}

// Image is artwork of an item.
type Image struct {
	Alt  string `xml:"alt,attr" json:"alt"`
	Type string `xml:"type,attr" json:"type"`
	URL  string `xml:"url,attr" json:"url"`
}

// Media is a playable version of an item.
type Media struct {
	ID                    int          `xml:"id,attr" json:"id"`
	Duration              int64        `xml:"duration,attr,omitempty" json:"duration,omitempty"`
	Bitrate               int64        `xml:"bitrate,attr" json:"bitrate"`
	Width                 int          `xml:"width,attr" json:"width"`
	Height                int          `xml:"height,attr" json:"height"`
	AspectRatio           float64      `xml:"aspectRatio,attr" json:"aspectRatio"`
	AudioChannels         int          `xml:"audioChannels,attr" json:"audioChannels"`
	AudioCodec            string       `xml:"audioCodec,attr" json:"audioCodec"`
	VideoCodec            string       `xml:"videoCodec,attr" json:"videoCodec"`
	VideoResolution       string       `xml:"videoResolution,attr" json:"videoResolution"`
	Container             string       `xml:"container,attr" json:"container"`
	VideoFrameRate        string       `xml:"videoFrameRate,attr,omitempty" json:"videoFrameRate,omitempty"`
	VideoProfile          string       `xml:"videoProfile,attr,omitempty" json:"videoProfile,omitempty"`
	OptimizedForStreaming int          `xml:"optimizedForStreaming,attr" json:"optimizedForStreaming"`
	HasVoiceActivity      plexapi.Flag `xml:"hasVoiceActivity,attr" json:"hasVoiceActivity"`
	Selected              plexapi.Flag `xml:"selected,attr,omitempty" json:"selected,omitempty"`
	Protocol              string       `xml:"protocol,attr,omitempty" json:"protocol,omitempty"`
	Part                  []Part       `xml:"Part" json:"Part"`
}

// Part is a file of a Media.
type Part struct {
	ID                    int          `xml:"id,attr" json:"id"`
	Key                   string       `xml:"key,attr,omitempty" json:"key,omitempty"` // none when transcoding
	Duration              int64        `xml:"duration,attr,omitempty" json:"duration,omitempty"`
	File                  string       `xml:"file,attr,omitempty" json:"file,omitempty"`
	Size                  int64        `xml:"size,attr,omitempty" json:"size,omitempty"`
	Container             string       `xml:"container,attr" json:"container"`
	VideoProfile          string       `xml:"videoProfile,attr,omitempty" json:"videoProfile,omitempty"`
	AudioProfile          string       `xml:"audioProfile,attr,omitempty" json:"audioProfile,omitempty"`
	Has64bitOffsets       plexapi.Flag `xml:"has64bitOffsets,attr" json:"has64bitOffsets"`
	OptimizedForStreaming plexapi.Flag `xml:"optimizedForStreaming,attr" json:"optimizedForStreaming"`
	Selected              plexapi.Flag `xml:"selected,attr,omitempty" json:"selected,omitempty"`
	Protocol              string       `xml:"protocol,attr,omitempty" json:"protocol,omitempty"`
	Decision              string       `xml:"decision,attr,omitempty" json:"decision,omitempty"`
	Stream                []Stream     `xml:"Stream" json:"Stream,omitzero"`
}

// Stream is a video (1), audio (2) or subtitle (3) track.
type Stream struct {
	ID         int    `xml:"id,attr" json:"id"`
	StreamType int    `xml:"streamType,attr" json:"streamType"`
	Index      *int   `xml:"index,attr,omitempty" json:"index,omitempty"`
	Codec      string `xml:"codec,attr" json:"codec"`
	Bitrate    int    `xml:"bitrate,attr,omitempty" json:"bitrate,omitempty"`

	BitDepth          *int     `xml:"bitDepth,attr,omitempty" json:"bitDepth,omitempty"`
	ChromaSubsampling string   `xml:"chromaSubsampling,attr,omitempty" json:"chromaSubsampling,omitempty"`
	Width             int      `xml:"width,attr,omitempty" json:"width,omitempty"`
	Height            int      `xml:"height,attr,omitempty" json:"height,omitempty"`
	FrameRate         float64  `xml:"frameRate,attr,omitempty" json:"frameRate,omitempty"`
	Level             *float64 `xml:"level,attr,omitempty" json:"level,omitempty"`
	RefFrames         *int     `xml:"refFrames,attr,omitempty" json:"refFrames,omitempty"`
	ColorSpace        string   `xml:"colorSpace,attr,omitempty" json:"colorSpace,omitempty"`
	ColorTrc          string   `xml:"colorTrc,attr,omitempty" json:"colorTrc,omitempty"`

	Channels           *int   `xml:"channels,attr,omitempty" json:"channels,omitempty"`
	AudioChannelLayout string `xml:"audioChannelLayout,attr,omitempty" json:"audioChannelLayout,omitempty"`
	SamplingRate       int    `xml:"samplingRate,attr,omitempty" json:"samplingRate,omitempty"`

	Profile         string        `xml:"profile,attr,omitempty" json:"profile,omitempty"`
	Default         plexapi.Flag  `xml:"default,attr" json:"default"`
	Forced          *plexapi.Flag `xml:"forced,attr,omitempty" json:"forced,omitempty"`
	HearingImpaired *plexapi.Flag `xml:"hearingImpaired,attr,omitempty" json:"hearingImpaired,omitempty"`
	Selected        *plexapi.Flag `xml:"selected,attr,omitempty" json:"selected,omitempty"`
	CanAutoSync     *plexapi.Flag `xml:"canAutoSync,attr,omitempty" json:"canAutoSync,omitempty"`

	Language             string `xml:"language,attr,omitempty" json:"language,omitempty"`
	LanguageCode         string `xml:"languageCode,attr,omitempty" json:"languageCode,omitempty"`
	LanguageTag          string `xml:"languageTag,attr,omitempty" json:"languageTag,omitempty"`
	Title                string `xml:"title,attr,omitempty" json:"title,omitempty"`
	DisplayTitle         string `xml:"displayTitle,attr" json:"displayTitle"`
	ExtendedDisplayTitle string `xml:"extendedDisplayTitle,attr" json:"extendedDisplayTitle"`
	Key                  string `xml:"key,attr,omitempty" json:"key,omitempty"`
	Format               string `xml:"format,attr,omitempty" json:"format,omitempty"`

	// Set only in a playback decision.
	Decision string       `xml:"decision,attr,omitempty" json:"decision,omitempty"`
	Location string       `xml:"location,attr,omitempty" json:"location,omitempty"`
	Burn     plexapi.Flag `xml:"burn,attr,omitempty" json:"burn,omitempty"`
}

type sectionList struct {
	Size      int            `xml:"size,attr" json:"size"`
	AllowSync plexapi.Flag   `xml:"allowSync,attr" json:"allowSync"`
	Title1    string         `xml:"title1,attr" json:"title1"`
	Directory []sectionEntry `xml:"Directory" json:"Directory"`
}

type sectionEntry struct {
	AllowSync        plexapi.Flag `xml:"allowSync,attr" json:"allowSync"`
	Art              string       `xml:"art,attr" json:"art"`
	Composite        string       `xml:"composite,attr" json:"composite"`
	Filters          plexapi.Flag `xml:"filters,attr" json:"filters"`
	Refreshing       plexapi.Flag `xml:"refreshing,attr" json:"refreshing"`
	Thumb            string       `xml:"thumb,attr" json:"thumb"`
	Key              string       `xml:"key,attr" json:"key"`
	Type             string       `xml:"type,attr" json:"type"`
	Title            string       `xml:"title,attr" json:"title"`
	Agent            string       `xml:"agent,attr" json:"agent"`
	Scanner          string       `xml:"scanner,attr" json:"scanner"`
	Language         string       `xml:"language,attr" json:"language"`
	UUID             string       `xml:"uuid,attr" json:"uuid"`
	UpdatedAt        int64        `xml:"updatedAt,attr" json:"updatedAt"`
	CreatedAt        int64        `xml:"createdAt,attr" json:"createdAt"`
	ScannedAt        int64        `xml:"scannedAt,attr" json:"scannedAt"`
	Content          plexapi.Flag `xml:"content,attr" json:"content"`
	Directory        plexapi.Flag `xml:"directory,attr" json:"directory"`
	ContentChangedAt int64        `xml:"contentChangedAt,attr" json:"contentChangedAt"`
	Hidden           int          `xml:"hidden,attr" json:"hidden"`
	Location         []location   `xml:"Location" json:"Location"`
}

type location struct {
	ID   int    `xml:"id,attr" json:"id"`
	Path string `xml:"path,attr" json:"path"`
}

// directoryList is a MediaContainer of menu entries: a section's views, sorts, filters or their values.
type directoryList struct {
	Size                int           `xml:"size,attr" json:"size"`
	AllowSync           *plexapi.Flag `xml:"allowSync,attr,omitempty" json:"allowSync,omitempty"`
	Art                 string        `xml:"art,attr,omitempty" json:"art,omitempty"`
	Identifier          string        `xml:"identifier,attr,omitempty" json:"identifier,omitempty"`
	LibrarySectionID    int           `xml:"librarySectionID,attr,omitempty" json:"librarySectionID,omitempty"`
	LibrarySectionTitle string        `xml:"librarySectionTitle,attr,omitempty" json:"librarySectionTitle,omitempty"`
	Thumb               string        `xml:"thumb,attr,omitempty" json:"thumb,omitempty"`
	Title1              string        `xml:"title1,attr,omitempty" json:"title1,omitempty"`
	ViewGroup           string        `xml:"viewGroup,attr,omitempty" json:"viewGroup,omitempty"`
	Directory           []directory   `xml:"Directory" json:"Directory"`
}

type directory struct {
	FastKey          string       `xml:"fastKey,attr,omitempty" json:"fastKey,omitempty"`
	Filter           string       `xml:"filter,attr,omitempty" json:"filter,omitempty"`
	FilterType       string       `xml:"filterType,attr,omitempty" json:"filterType,omitempty"`
	Key              string       `xml:"key,attr" json:"key"`
	Secondary        plexapi.Flag `xml:"secondary,attr,omitempty" json:"secondary,omitempty"`
	Title            string       `xml:"title,attr" json:"title"`
	Type             string       `xml:"type,attr,omitempty" json:"type,omitempty"`
	DefaultDirection string       `xml:"defaultDirection,attr,omitempty" json:"defaultDirection,omitempty"`
	Active           plexapi.Flag `xml:"active,attr,omitempty" json:"active,omitempty"`
}

type noSettings struct {
	Size    int        `xml:"size,attr" json:"size"`
	Setting []struct{} `xml:"Setting" json:"Setting"`
}
