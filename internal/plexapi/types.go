package plexapi

import (
	"encoding/json"
	"encoding/xml"
	"fmt"
)

// LibraryIdentifier names the library provider to clients.
const LibraryIdentifier = "com.plexapp.plugins.library"

// Container is a MediaContainer holding nothing but its count.
type Container struct {
	Size    int    `xml:"size,attr" json:"size"`
	Content string `xml:"content,attr,omitempty" json:"content,omitempty"`
}

type identity struct {
	Size              int    `xml:"size,attr" json:"size"`
	APIVersion        string `xml:"apiVersion,attr" json:"apiVersion"`
	Claimed           Flag   `xml:"claimed,attr" json:"claimed"`
	MachineIdentifier string `xml:"machineIdentifier,attr" json:"machineIdentifier"`
	Version           string `xml:"version,attr" json:"version"`
}

// serverAttributes are what both the root and the providers say about the server.
type serverAttributes struct {
	AllowCameraUpload             Flag   `xml:"allowCameraUpload,attr" json:"allowCameraUpload"`
	AllowChannelAccess            Flag   `xml:"allowChannelAccess,attr" json:"allowChannelAccess"`
	AllowMediaDeletion            Flag   `xml:"allowMediaDeletion,attr" json:"allowMediaDeletion"`
	AllowSharing                  Flag   `xml:"allowSharing,attr" json:"allowSharing"`
	AllowSync                     Flag   `xml:"allowSync,attr" json:"allowSync"`
	AllowTuners                   Flag   `xml:"allowTuners,attr" json:"allowTuners"`
	APIVersion                    string `xml:"apiVersion,attr" json:"apiVersion"`
	BackgroundProcessing          Flag   `xml:"backgroundProcessing,attr" json:"backgroundProcessing"`
	Certificate                   Flag   `xml:"certificate,attr" json:"certificate"`
	CompanionProxy                Flag   `xml:"companionProxy,attr" json:"companionProxy"`
	CountryCode                   string `xml:"countryCode,attr" json:"countryCode"`
	Diagnostics                   string `xml:"diagnostics,attr" json:"diagnostics"`
	EventStream                   Flag   `xml:"eventStream,attr" json:"eventStream"`
	FriendlyName                  string `xml:"friendlyName,attr" json:"friendlyName"`
	LiveTV                        int    `xml:"livetv,attr" json:"livetv"`
	MachineIdentifier             string `xml:"machineIdentifier,attr" json:"machineIdentifier"`
	MusicAnalysis                 int    `xml:"musicAnalysis,attr" json:"musicAnalysis"`
	MyPlex                        Flag   `xml:"myPlex,attr" json:"myPlex"`
	MyPlexMappingState            string `xml:"myPlexMappingState,attr" json:"myPlexMappingState"`
	MyPlexSigninState             string `xml:"myPlexSigninState,attr" json:"myPlexSigninState"`
	MyPlexSubscription            Flag   `xml:"myPlexSubscription,attr" json:"myPlexSubscription"`
	MyPlexUsername                string `xml:"myPlexUsername,attr" json:"myPlexUsername"`
	OwnerFeatures                 string `xml:"ownerFeatures,attr" json:"ownerFeatures"`
	Platform                      string `xml:"platform,attr" json:"platform"`
	PlatformVersion               string `xml:"platformVersion,attr" json:"platformVersion"`
	PluginHost                    Flag   `xml:"pluginHost,attr" json:"pluginHost"`
	PushNotifications             Flag   `xml:"pushNotifications,attr" json:"pushNotifications"`
	ReadOnlyLibraries             Flag   `xml:"readOnlyLibraries,attr" json:"readOnlyLibraries"`
	StreamingBrainABRVersion      int    `xml:"streamingBrainABRVersion,attr" json:"streamingBrainABRVersion"`
	StreamingBrainVersion         int    `xml:"streamingBrainVersion,attr" json:"streamingBrainVersion"`
	Sync                          Flag   `xml:"sync,attr" json:"sync"`
	TranscoderActiveVideoSessions int    `xml:"transcoderActiveVideoSessions,attr" json:"transcoderActiveVideoSessions"`
	TranscoderAudio               Flag   `xml:"transcoderAudio,attr" json:"transcoderAudio"`
	TranscoderLyrics              Flag   `xml:"transcoderLyrics,attr" json:"transcoderLyrics"`
	TranscoderSubtitles           Flag   `xml:"transcoderSubtitles,attr" json:"transcoderSubtitles"`
	TranscoderVideo               Flag   `xml:"transcoderVideo,attr" json:"transcoderVideo"`
	TranscoderVideoBitrates       string `xml:"transcoderVideoBitrates,attr" json:"transcoderVideoBitrates"`
	TranscoderVideoQualities      string `xml:"transcoderVideoQualities,attr" json:"transcoderVideoQualities"`
	TranscoderVideoResolutions    string `xml:"transcoderVideoResolutions,attr" json:"transcoderVideoResolutions"`
	UpdatedAt                     int64  `xml:"updatedAt,attr" json:"updatedAt"`
	Updater                       Flag   `xml:"updater,attr" json:"updater"`
	Version                       string `xml:"version,attr" json:"version"`
	VoiceSearch                   Flag   `xml:"voiceSearch,attr" json:"voiceSearch"`
}

type root struct {
	Size int `xml:"size,attr" json:"size"`
	serverAttributes
	HubSearch       Flag            `xml:"hubSearch,attr" json:"hubSearch"`
	ItemClusters    Flag            `xml:"itemClusters,attr" json:"itemClusters"`
	MediaProviders  Flag            `xml:"mediaProviders,attr" json:"mediaProviders"`
	Multiuser       Flag            `xml:"multiuser,attr" json:"multiuser"`
	TranscoderPhoto Flag            `xml:"transcoderPhoto,attr" json:"transcoderPhoto"`
	Directory       []rootDirectory `xml:"Directory" json:"Directory"`
}

type rootDirectory struct {
	Count int    `xml:"count,attr" json:"count"`
	Key   string `xml:"key,attr" json:"key"`
	Title string `xml:"title,attr" json:"title"`
}

type providers struct {
	Size int `xml:"size,attr" json:"size"`
	serverAttributes
	MediaProvider []mediaProvider `xml:"MediaProvider" json:"MediaProvider"`
}

type mediaProvider struct {
	Identifier string    `xml:"identifier,attr" json:"identifier"`
	Title      string    `xml:"title,attr" json:"title"`
	Types      string    `xml:"types,attr" json:"types"`
	Protocols  string    `xml:"protocols,attr" json:"protocols"`
	Feature    []feature `xml:"Feature" json:"Feature"`
}

type feature struct {
	Flavor        string              `xml:"flavor,attr,omitempty" json:"flavor,omitempty"`
	Key           string              `xml:"key,attr,omitempty" json:"key,omitempty"`
	ScrobbleKey   string              `xml:"scrobbleKey,attr,omitempty" json:"scrobbleKey,omitempty"`
	Type          string              `xml:"type,attr" json:"type"`
	UnscrobbleKey string              `xml:"unscrobbleKey,attr,omitempty" json:"unscrobbleKey,omitempty"`
	Directory     []providerDirectory `xml:"Directory" json:"Directory,omitempty"`
	Action        []action            `xml:"Action" json:"Action,omitempty"`
}

type action struct {
	ID  string `xml:"id,attr" json:"id"`
	Key string `xml:"key,attr" json:"key"`
}

// providerDirectory is Home, which has only a hub key and a title, or a library section.
type providerDirectory struct {
	Agent      string  `xml:"agent,attr,omitempty" json:"agent,omitempty"`
	Language   string  `xml:"language,attr,omitempty" json:"language,omitempty"`
	Refreshing *Flag   `xml:"refreshing,attr,omitempty" json:"refreshing,omitempty"`
	Scanner    string  `xml:"scanner,attr,omitempty" json:"scanner,omitempty"`
	UUID       string  `xml:"uuid,attr,omitempty" json:"uuid,omitempty"`
	ID         string  `xml:"id,attr,omitempty" json:"id,omitempty"`
	Key        string  `xml:"key,attr,omitempty" json:"key,omitempty"`
	HubKey     string  `xml:"hubKey,attr" json:"hubKey"`
	Type       string  `xml:"type,attr,omitempty" json:"type,omitempty"`
	Title      string  `xml:"title,attr" json:"title"`
	UpdatedAt  int64   `xml:"updatedAt,attr,omitempty" json:"updatedAt,omitempty"`
	ScannedAt  int64   `xml:"scannedAt,attr,omitempty" json:"scannedAt,omitempty"`
	Pivot      []pivot `xml:"Pivot" json:"Pivot,omitempty"`
}

type pivot struct {
	ID      string `xml:"id,attr" json:"id"`
	Key     string `xml:"key,attr" json:"key"`
	Type    string `xml:"type,attr" json:"type"`
	Title   string `xml:"title,attr" json:"title"`
	Context string `xml:"context,attr" json:"context"`
	Symbol  string `xml:"symbol,attr" json:"symbol"`
}

type servers struct {
	Size   int           `xml:"size,attr" json:"size"`
	Server []serverEntry `xml:"Server" json:"Server"`
}

type serverEntry struct {
	Name              string `xml:"name,attr" json:"name"`
	Host              string `xml:"host,attr" json:"host"`
	Address           string `xml:"address,attr" json:"address"`
	Port              int    `xml:"port,attr" json:"port"`
	MachineIdentifier string `xml:"machineIdentifier,attr" json:"machineIdentifier"`
	Version           string `xml:"version,attr" json:"version"`
}

type myPlex struct {
	AuthToken            string `xml:"authToken,attr" json:"authToken"`
	Username             string `xml:"username,attr" json:"username"`
	MappingState         string `xml:"mappingState,attr" json:"mappingState"`
	MappingError         string `xml:"mappingError,attr" json:"mappingError"`
	SignInState          string `xml:"signInState,attr" json:"signInState"`
	PublicAddress        string `xml:"publicAddress,attr" json:"publicAddress"`
	PublicPort           int    `xml:"publicPort,attr" json:"publicPort"`
	PrivateAddress       string `xml:"privateAddress,attr" json:"privateAddress"`
	PrivatePort          int    `xml:"privatePort,attr" json:"privatePort"`
	SubscriptionFeatures string `xml:"subscriptionFeatures,attr" json:"subscriptionFeatures"`
	SubscriptionActive   Flag   `xml:"subscriptionActive,attr" json:"subscriptionActive"`
	SubscriptionState    string `xml:"subscriptionState,attr" json:"subscriptionState"`
}

type settings struct {
	Size    int       `xml:"size,attr" json:"size"`
	Setting []setting `xml:"Setting" json:"Setting"`
}

type setting struct {
	ID         string `xml:"id,attr" json:"id"`
	Label      string `xml:"label,attr" json:"label"`
	Summary    string `xml:"summary,attr" json:"summary"`
	Type       string `xml:"type,attr" json:"type"`
	Default    value  `xml:"default,attr" json:"default"`
	Value      value  `xml:"value,attr" json:"value"`
	Hidden     Flag   `xml:"hidden,attr" json:"hidden"`
	Advanced   Flag   `xml:"advanced,attr" json:"advanced"`
	Group      string `xml:"group,attr" json:"group"`
	EnumValues string `xml:"enumValues,attr,omitempty" json:"enumValues,omitempty"`
}

// value is that of a setting: a string, a number or a boolean.
type value struct{ of any }

func (v value) MarshalJSON() ([]byte, error) { return json.Marshal(v.of) }

func (v value) MarshalXMLAttr(name xml.Name) (xml.Attr, error) {
	if b, ok := v.of.(bool); ok {
		return Flag(b).MarshalXMLAttr(name)
	}
	return xml.Attr{Name: name, Value: fmt.Sprint(v.of)}, nil
}

type profiles struct {
	Size    int       `xml:"size,attr" json:"size"`
	Profile []profile `xml:"Profile" json:"Profile"`
}

type profile struct {
	Key   string `xml:"key,attr" json:"key"`
	Title string `xml:"title,attr" json:"title"`
}

type accounts struct {
	Size       int       `xml:"size,attr" json:"size"`
	Identifier string    `xml:"identifier,attr" json:"identifier"`
	Account    []account `xml:"Account" json:"Account"`
}

type account struct {
	ID                      int    `xml:"id,attr" json:"id"`
	Key                     string `xml:"key,attr" json:"key"`
	Name                    string `xml:"name,attr" json:"name"`
	DefaultAudioLanguage    string `xml:"defaultAudioLanguage,attr" json:"defaultAudioLanguage"`
	AutoSelectAudio         Flag   `xml:"autoSelectAudio,attr" json:"autoSelectAudio"`
	DefaultSubtitleLanguage string `xml:"defaultSubtitleLanguage,attr" json:"defaultSubtitleLanguage"`
	SubtitleMode            int    `xml:"subtitleMode,attr" json:"subtitleMode"`
	Thumb                   string `xml:"thumb,attr" json:"thumb"`
}

type devices struct {
	Size   int      `xml:"size,attr" json:"size"`
	Device []device `xml:"Device" json:"Device"`
}

type device struct {
	ID               int    `xml:"id,attr" json:"id"`
	Name             string `xml:"name,attr" json:"name"`
	Platform         string `xml:"platform,attr" json:"platform"`
	ClientIdentifier string `xml:"clientIdentifier,attr" json:"clientIdentifier"`
	CreatedAt        int64  `xml:"createdAt,attr" json:"createdAt"`
}
