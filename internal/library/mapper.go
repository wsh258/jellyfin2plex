package library

import (
	"cmp"
	"encoding/xml"
	"math"
	"net/url"
	"path"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
	"github.com/sam-truscott/jellyfin2plex/internal/store"
)

const ticksPerMs = 10_000

// TicksToMs converts Jellyfin's ticks; 0 means unknown.
func TicksToMs(ticks int64) int64 {
	if ticks <= 0 {
		return 0
	}
	return (ticks + ticksPerMs/2) / ticksPerMs
}

func unixSeconds(iso string) (int64, bool) {
	for _, layout := range []string{time.RFC3339Nano, "2006-01-02T15:04:05.999999999", time.DateOnly} {
		if t, err := time.Parse(layout, iso); err == nil {
			return t.Unix(), true
		}
	}
	return 0, false
}

// NormalizeContainer names a container as Plex does, going by the file's extension if need be.
func NormalizeContainer(raw, filePath string) string {
	c := strings.ToLower(raw)
	has := func(parts ...string) bool {
		return slices.ContainsFunc(parts, func(p string) bool { return strings.Contains(c, p) })
	}
	switch {
	case has("matroska", "mkv"):
		return "mkv"
	case has("mp4", "m4v", "mov"):
		return "mp4"
	case has("mpegts") || c == "ts" || c == "m2ts":
		return "mpegts"
	case has("webm"):
		return "webm"
	case has("avi"):
		return "avi"
	case has("rmvb") || c == "rm":
		return "rmvb"
	case has("flv"):
		return "flv"
	case has("asf", "wmv"):
		return "asf"
	case c == "mpeg" || c == "mpg":
		return "mpeg"
	case has("ogg"):
		return "ogg"
	}
	file, _, _ := strings.Cut(filePath, "?")
	switch ext := strings.TrimPrefix(strings.ToLower(path.Ext(file)), "."); ext {
	case "mkv", "mp4", "webm", "avi", "rmvb", "flv":
		return ext
	case "m4v", "mov":
		return "mp4"
	case "ts":
		return "mpegts"
	case "rm":
		return "rmvb"
	case "asf", "wmv":
		return "asf"
	case "mpg", "mpeg":
		return "mpeg"
	case "ogg", "ogv":
		return "ogg"
	}
	return "mp4"
}

// codec looks a codec up by its aliases; an unknown one is itself.
func codec(raw, fallback string, aliases map[string]string) string {
	c := strings.ToLower(raw)
	if name, ok := aliases[c]; ok {
		return name
	}
	return cmp.Or(c, fallback)
}

var videoCodecs = map[string]string{
	"h264": "h264", "avc": "h264", "avc1": "h264", "hevc": "hevc", "h265": "hevc", "hev1": "hevc",
	"hvc1": "hevc", "mpeg2": "mpeg2video",
}

var audioCodecs = map[string]string{
	"mp4a": "aac", "a52": "ac3", "ec-3": "eac3", "dd+": "eac3", "dts": "dca",
}

var subtitleCodecs = map[string]string{
	"subrip": "srt", "ssa": "ass", "webvtt": "vtt", "pgssub": "pgs", "hdmv_pgs_subtitle": "pgs",
	"dvdsub": "vobsub", "tx3g": "mov_text",
}

// NormalizeVideoCodec names a video codec as Plex does.
func NormalizeVideoCodec(raw string) string { return codec(raw, "h264", videoCodecs) }

// NormalizeAudioCodec names an audio codec as Plex does.
func NormalizeAudioCodec(raw string) string {
	if strings.HasPrefix(strings.ToLower(raw), "pcm") {
		return "pcm"
	}
	return codec(raw, "aac", audioCodecs)
}

// NormalizeSubtitleCodec names a subtitle codec as Plex does.
func NormalizeSubtitleCodec(raw string) string { return codec(raw, "srt", subtitleCodecs) }

// IsImageSubtitle reports whether a subtitle codec holds pictures rather than text.
func IsImageSubtitle(codec string) bool {
	switch strings.ToLower(codec) {
	case "pgs", "vobsub", "dvb_subtitle", "dvdsub", "pgssub":
		return true
	}
	return false
}

func resolutionLabel(width, height int) string {
	switch {
	case width >= 3200 || height >= 1800:
		return "4k"
	case height >= 900 || width >= 1600:
		return "1080"
	case height >= 600 || width >= 1000:
		return "720"
	case height >= 400 || width >= 640:
		return "480"
	}
	return "sd"
}

func frameRateLabel(fps float64) string {
	switch {
	case fps == 0:
		return ""
	case fps >= 55:
		return "60p"
	case fps >= 45:
		return "50p"
	case fps >= 28:
		return "30p"
	case fps >= 24.5:
		return "25p"
	}
	return "24p"
}

var languages = map[string][3]string{
	"zho": {"Chinese", "zho", "zh"}, "chi": {"Chinese", "zho", "zh"}, "zh": {"Chinese", "zho", "zh"},
	"chs": {"Chinese (Simplified)", "zho", "zh-CN"}, "cht": {"Chinese (Traditional)", "zho", "zh-TW"},
	"eng": {"English", "eng", "en"}, "en": {"English", "eng", "en"},
	"jpn": {"Japanese", "jpn", "ja"}, "ja": {"Japanese", "jpn", "ja"},
	"kor": {"Korean", "kor", "ko"}, "ko": {"Korean", "kor", "ko"},
	"fra": {"French", "fra", "fr"}, "fre": {"French", "fra", "fr"},
	"deu": {"German", "deu", "de"}, "ger": {"German", "deu", "de"},
	"spa": {"Spanish", "spa", "es"}, "rus": {"Russian", "rus", "ru"},
	"und": {"Unknown", "und", "und"},
}

func languageOf(code string) (name, three, tag string) {
	if code == "" {
		return "", "", ""
	}
	c := strings.ToLower(code)
	if hit, ok := languages[c]; ok {
		return hit[0], hit[1], hit[2]
	}
	first := func(n int) string {
		runes := []rune(c)
		return string(runes[:min(n, len(runes))])
	}
	return code, first(3), first(2)
}

// toFixed rounds as JavaScript's Number(v.toFixed(digits)) does, with ties going up.
func toFixed(v float64, digits int) float64 {
	scale := math.Pow10(digits)
	scaled := v * scale
	if math.FMA(v, scale, -scaled) == 0 && scaled-math.Floor(scaled) == 0.5 {
		return math.Ceil(scaled) / scale
	}
	rounded, _ := strconv.ParseFloat(strconv.FormatFloat(v, 'f', digits, 64), 64)
	return rounded
}

// encodeComponent is JavaScript's encodeURIComponent.
func encodeComponent(s string) string {
	return componentFixes.Replace(url.QueryEscape(s))
}

var componentFixes = strings.NewReplacer("+", "%20", "%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*")

func value[T any](p *T, fallback T) T {
	if p == nil {
		return fallback
	}
	return *p
}

func guids(item jellyfin.Item) (primary string, all []GUID) {
	tmdb, imdb, tvdb := item.ProviderIDs["Tmdb"], item.ProviderIDs["Imdb"], item.ProviderIDs["Tvdb"]
	primary = "local://" + item.ID
	if tvdb != "" {
		primary = "com.plexapp.agents.thetvdb://" + tvdb + "?lang=zh"
	}
	if imdb != "" {
		primary = "com.plexapp.agents.imdb://" + imdb + "?lang=zh"
	}
	if tmdb != "" {
		primary = "com.plexapp.agents.themoviedb://" + tmdb + "?lang=zh"
		all = append(all, GUID{"tmdb://" + tmdb})
	}
	if imdb != "" {
		all = append(all, GUID{"imdb://" + imdb})
	}
	if tvdb != "" {
		all = append(all, GUID{"tvdb://" + tvdb})
	}
	return primary, all
}

// estimateSize is the file's size, or an estimate if Jellyfin reports none, so that clients do not take
// the video as empty.
func estimateSize(source jellyfin.MediaSource, durationMs int64) int64 {
	switch {
	case source.Size != 0:
		return source.Size
	case durationMs > 0:
		bitrate := value(source.Bitrate, 4_000_000)
		return max(10_000_000, int64(math.Round(float64(bitrate)/8*(float64(durationMs)/1000))))
	}
	return 1_500_000_000
}

// StreamID names a stream of an item to clients.
func StreamID(ratingKey, index int) int { return ratingKey*1000 + max(0, min(999, index)) }

// ParseStreamID reverses StreamID.
func ParseStreamID(id string) (ratingKey, index int, ok bool) {
	n, err := strconv.Atoi(id)
	if err != nil || n < 1000 {
		return 0, 0, false
	}
	return n / 1000, n % 1000, true
}

// mapStreams lists the tracks of a source. exposeKeys gives embedded text subtitles a URL too.
func mapStreams(streams []jellyfin.Stream, ratingKey int, selection store.TrackSelection, exposeKeys bool) []Stream {
	result := []Stream{}
	audioPicked := false
	audio := value(selection.AudioStreamIndex, -1)
	explicitAudio := selection.AudioStreamIndex != nil && slices.ContainsFunc(streams, func(s jellyfin.Stream) bool {
		return s.Type == "Audio" && s.Index == audio
	})
	for _, s := range streams {
		// External files are not in the container, so they do not count towards its indexes.
		index := s.Index
		if !s.IsExternal {
			for _, x := range streams {
				if x.IsExternal && x.Index < s.Index {
					index--
				}
			}
		}
		index = max(0, index)
		out := Stream{ID: StreamID(ratingKey, s.Index), Index: &index, Default: plexapi.Flag(s.IsDefault),
			Profile: strings.ToLower(s.Profile), Title: s.Title, Bitrate: (s.BitRate + 500) / 1000}
		language, languageCode, languageTag := languageOf(s.Language)
		title := func(kind string) {
			out.DisplayTitle = cmp.Or(s.DisplayTitle, cmp.Or(language, kind)+" ("+strings.ToUpper(out.Codec)+")")
		}

		switch s.Type {
		case "Video":
			out.StreamType, out.Codec, out.Title = 1, NormalizeVideoCodec(s.Codec), ""
			out.BitDepth = new(value(s.BitDepth, 8))
			out.ChromaSubsampling = "4:2:0"
			out.Width, out.Height = s.Width, s.Height
			if fps := value(s.AverageFrameRate, value(s.RealFrameRate, 0)); fps != 0 {
				out.FrameRate = toFixed(fps, 3)
			}
			out.Level, out.RefFrames = s.Level, s.RefFrames
			out.DisplayTitle = cmp.Or(s.DisplayTitle, strings.ToUpper(out.Codec))
			if s.DisplayTitle == "" && s.Height != 0 {
				out.DisplayTitle = strconv.Itoa(s.Height) + "p (" + strings.ToUpper(out.Codec) + ")"
			}
			if r := s.VideoRangeType; r != "" && r != "SDR" && r != "Unknown" {
				out.ColorSpace, out.ColorTrc = "bt2020nc", "smpte2084"
				if strings.Contains(strings.ToLower(r), "hlg") {
					out.ColorTrc = "arib-std-b67"
				}
			}
		case "Audio":
			out.StreamType, out.Codec = 2, NormalizeAudioCodec(s.Codec)
			selected := !audioPicked
			if explicitAudio {
				selected = s.Index == audio
			}
			audioPicked = audioPicked || selected
			out.Selected = new(plexapi.Flag(selected))
			out.Channels = new(value(s.Channels, 2))
			layout := "stereo"
			if value(s.Channels, 0) >= 6 {
				layout = "5.1"
			}
			out.AudioChannelLayout = value(s.ChannelLayout, layout)
			out.SamplingRate = value(s.SampleRate, 48000)
			out.Language, out.LanguageCode, out.LanguageTag = language, languageCode, languageTag
			title("Audio")
		case "Subtitle":
			out.StreamType, out.Codec = 3, NormalizeSubtitleCodec(s.Codec)
			out.Profile, out.Bitrate = "", 0
			if s.IsExternal {
				out.Index = nil
			}
			chosen := value(selection.SubtitleStreamIndex, -1)
			out.Selected = new(plexapi.Flag(chosen >= 0 && s.Index == chosen))
			out.Forced = new(plexapi.Flag(s.IsForced))
			out.HearingImpaired = new(plexapi.Flag(s.IsHearingImpaired))
			out.Language, out.LanguageCode, out.LanguageTag = language, languageCode, languageTag
			title("Subtitle")
			switch {
			case IsImageSubtitle(out.Codec):
				out.CanAutoSync = new(plexapi.Flag(false))
			case s.IsExternal || exposeKeys:
				out.Format = "srt"
				if out.Codec == "vtt" || (out.Codec == "ass" && !exposeKeys) {
					out.Format = out.Codec
				}
				out.Key = "/library/streams/" + strconv.Itoa(out.ID) + "?format=" + out.Format
			}
		default:
			continue
		}
		out.ExtendedDisplayTitle = out.DisplayTitle
		result = append(result, out)
	}
	return result
}

// MapOptions says how much of an item to describe.
type MapOptions struct {
	ExposeSubtitleKeys bool // embedded text subtitles get a URL, for clients which cannot read them
	Full               bool // streams, cast, genres and the rest
}

func (l *Library) mapMedia(item jellyfin.Item, ratingKey int, o MapOptions) []Media {
	if len(item.MediaSources) == 0 {
		return nil
	}
	source := item.MediaSources[0]
	streams := source.MediaStreams
	if streams == nil {
		streams = item.MediaStreams
	}
	selection := l.store.TrackSelection(strconv.Itoa(ratingKey))

	find := func(match func(jellyfin.Stream) bool) *jellyfin.Stream {
		if i := slices.IndexFunc(streams, match); i >= 0 {
			return &streams[i]
		}
		return nil
	}
	video := find(func(s jellyfin.Stream) bool { return s.Type == "Video" })
	audio := find(func(s jellyfin.Stream) bool { return s.Type == "Audio" && s.IsDefault })
	if audio == nil {
		audio = find(func(s jellyfin.Stream) bool { return s.Type == "Audio" })
	}
	v, a := value(video, jellyfin.Stream{}), value(audio, jellyfin.Stream{})

	container := NormalizeContainer(cmp.Or(source.Container, item.Container), cmp.Or(source.Path, item.Path))
	duration := TicksToMs(cmp.Or(source.RunTimeTicks, item.RunTimeTicks))
	size := estimateSize(source, duration)
	bitrate := int64(4000)
	if rate := value(source.Bitrate, 0); rate != 0 {
		bitrate = int64(math.Round(float64(rate) / 1000))
	} else if duration > 0 {
		bitrate = int64(math.Round(float64(size) * 8 / float64(duration)))
	}
	width, height := cmp.Or(v.Width, 1920), cmp.Or(v.Height, 1080)
	ts, ok := unixSeconds(item.DateCreated)
	if !ok {
		ts = time.Now().Unix()
	}
	ext := container
	if ext == "mpegts" {
		ext = "ts"
	}
	id := strconv.Itoa(ratingKey)

	part := Part{
		ID:       ratingKey,
		Key:      "/library/parts/" + id + "/" + strconv.FormatInt(ts, 10) + "/file." + ext,
		Duration: duration,
		// Always synthetic: the real path or remote URL would show clients the server's directories, or
		// credentials.
		File:                  "/media/" + id + "." + ext,
		Size:                  size,
		Container:             container,
		VideoProfile:          strings.ToLower(v.Profile),
		AudioProfile:          strings.ToLower(a.Profile),
		Has64bitOffsets:       container == "mp4",
		OptimizedForStreaming: container == "mp4",
	}
	if o.Full && len(streams) > 0 {
		part.Stream = mapStreams(streams, ratingKey, selection, o.ExposeSubtitleKeys)
	}

	optimized := 0
	if container == "mp4" {
		optimized = 1
	}
	return []Media{{
		ID:                    ratingKey,
		Duration:              duration,
		Bitrate:               bitrate,
		Width:                 width,
		Height:                height,
		AspectRatio:           toFixed(float64(width)/float64(height), 2),
		AudioChannels:         value(a.Channels, 2),
		AudioCodec:            NormalizeAudioCodec(a.Codec),
		VideoCodec:            NormalizeVideoCodec(v.Codec),
		VideoResolution:       resolutionLabel(width, height),
		Container:             container,
		VideoFrameRate:        frameRateLabel(value(v.AverageFrameRate, value(v.RealFrameRate, 0))),
		VideoProfile:          strings.ToLower(v.Profile),
		OptimizedForStreaming: optimized,
		Part:                  []Part{part},
	}}
}

var itemTypes = map[string]string{"Movie": "movie", "Series": "show", "Season": "season", "Episode": "episode"}

// Map describes a Jellyfin item as Plex would. section may be nil.
func (l *Library) Map(item jellyfin.Item, section *store.Section, o MapOptions) Metadata {
	ratingKey := l.store.RatingKey(item.ID)
	id := strconv.Itoa(ratingKey)
	ts, ok := unixSeconds(item.DateCreated)
	if !ok {
		if ts, ok = unixSeconds(item.PremiereDate); !ok {
			ts = time.Now().Unix()
		}
	}
	stamp := strconv.FormatInt(ts, 10)
	kind := cmp.Or(itemTypes[item.Type], "movie")
	var sourceTicks int64
	if len(item.MediaSources) > 0 {
		sourceTicks = item.MediaSources[0].RunTimeTicks
	}

	node := Metadata{
		XMLName:       xml.Name{Local: plexapi.ElementName(kind)},
		RatingKey:     id,
		Key:           "/library/metadata/" + id,
		Type:          kind,
		Title:         item.Name,
		TitleSort:     item.SortName,
		Summary:       item.Overview,
		ContentRating: item.OfficialRating,
		Year:          item.ProductionYear,
		Duration:      TicksToMs(cmp.Or(item.RunTimeTicks, sourceTicks)),
		ViewOffset:    TicksToMs(item.UserData.PlaybackPositionTicks),
		ViewCount:     max(0, item.UserData.PlayCount),
		AddedAt:       ts,
		UpdatedAt:     ts,
	}
	if kind == "show" || kind == "season" {
		node.Key += "/children"
	}
	var all []GUID
	node.GUID, all = guids(item)
	if item.OriginalTitle != item.Name {
		node.OriginalTitle = item.OriginalTitle
	}
	if len(item.Taglines) > 0 {
		node.Tagline = item.Taglines[0]
	}
	if item.CommunityRating != 0 {
		node.Rating = toFixed(item.CommunityRating, 1)
		node.AudienceRating = node.Rating
	}
	if len(item.PremiereDate) >= 10 {
		node.OriginallyAvailableAt = item.PremiereDate[:10]
	}
	if node.ViewCount == 0 && item.UserData.Played {
		node.ViewCount = 1
	}
	if viewed, ok := unixSeconds(item.UserData.LastPlayedDate); ok {
		node.LastViewedAt = &viewed
	}
	if len(item.Studios) > 0 {
		node.Studio = item.Studios[0].Name
	}
	if section != nil {
		node.LibrarySectionID = section.ID
		node.LibrarySectionKey = "/library/sections/" + strconv.Itoa(section.ID)
		node.LibrarySectionTitle = section.Title
	}

	// The key, thumbnail and backdrop of a related item.
	related := func(itemID string) (key, path, thumb, art string) {
		key = strconv.Itoa(l.store.RatingKey(itemID))
		path = "/library/metadata/" + key
		return key, path, path + "/thumb/" + stamp, path + "/art/" + stamp
	}
	if item.ImageTags["Primary"] != "" {
		node.Thumb = "/library/metadata/" + id + "/thumb/" + stamp
	}
	if len(item.BackdropImageTags) > 0 {
		node.Art = "/library/metadata/" + id + "/art/" + stamp
	}

	switch kind {
	case "show":
		leaves := value(item.RecursiveItemCount, 0)
		node.LeafCount = &leaves
		node.ViewedLeafCount = new(max(0, leaves-value(item.UserData.UnplayedItemCount, leaves)))
		node.ChildCount = new(value(item.ChildCount, 1))
	case "season":
		node.Index = new(value(item.IndexNumber, 1))
		leaves := value(item.RecursiveItemCount, value(item.ChildCount, 0))
		node.LeafCount = &leaves
		node.ViewedLeafCount = new(max(0, leaves-value(item.UserData.UnplayedItemCount, 0)))
		if item.SeriesID != "" {
			key, path, thumb, art := related(item.SeriesID)
			node.ParentRatingKey, node.ParentKey, node.ParentTitle = key, path, item.SeriesName
			node.ParentThumb, node.ParentArt = thumb, art
			node.Thumb, node.Art = cmp.Or(node.Thumb, thumb), cmp.Or(node.Art, art)
		}
	case "episode":
		node.Index = new(value(item.IndexNumber, 1))
		node.ParentIndex = new(value(item.ParentIndexNumber, 1))
		if item.SeasonID != "" {
			key, path, thumb, _ := related(item.SeasonID)
			node.ParentRatingKey, node.ParentKey, node.ParentThumb = key, path, thumb
			node.ParentTitle = cmp.Or(item.SeasonName, "Season "+strconv.Itoa(*node.ParentIndex))
		}
		if item.SeriesID != "" {
			key, path, thumb, art := related(item.SeriesID)
			node.GrandparentRatingKey, node.GrandparentKey, node.GrandparentTitle = key, path, item.SeriesName
			node.GrandparentThumb, node.GrandparentArt = thumb, art
			node.Art, node.Thumb = cmp.Or(node.Art, art), cmp.Or(node.Thumb, thumb)
		}
	}

	if kind == "movie" || kind == "episode" {
		node.Media = l.mapMedia(item, ratingKey, o)
	}
	if !o.Full {
		return node
	}

	node.GUIDs = all
	for i, g := range item.Genres {
		node.Genre = append(node.Genre, Genre{ID: i + 1, Filter: "genre=" + encodeComponent(g), Tag: g})
	}
	for _, p := range item.People {
		switch p.Type {
		case "Director":
			node.Director = append(node.Director, Tag{len(node.Director) + 1, p.Name})
		case "Writer":
			node.Writer = append(node.Writer, Tag{len(node.Writer) + 1, p.Name})
		case "Actor":
			if len(node.Role) < 20 {
				role := Role{ID: len(node.Role) + 1, Tag: p.Name, Role: p.Role}
				if p.ID != "" {
					_, _, role.Thumb, _ = related(p.ID)
				}
				node.Role = append(node.Role, role)
			}
		}
	}
	if node.Thumb != "" {
		node.Image = append(node.Image, Image{item.Name, "coverPoster", node.Thumb})
	}
	if node.Art != "" {
		node.Image = append(node.Image, Image{item.Name, "background", node.Art})
	}
	return node
}
