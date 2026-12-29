package playback

import (
	"bytes"
	"cmp"
	"context"
	"crypto/hmac"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/sam-truscott/jellyfin2plex/internal/jellyfin"
	"github.com/sam-truscott/jellyfin2plex/internal/library"
	"github.com/sam-truscott/jellyfin2plex/internal/plexapi"
)

const (
	maxPlaylist = 8 << 20
	maxSegment  = 128 << 20
)

var errTooLarge = errors.New("response too large")

// encoding is the transcoding Jellyfin does for a session, and what it was asked for.
type encoding struct {
	jf                      *jellyfin.Client
	signature               string
	deviceID, playSessionID string
	clientID                string
}

func (e *encoding) transcoding() (clientID, deviceID, playSessionID string) {
	return e.clientID, e.deviceID, e.playSessionID
}

func (e *encoding) stop() {
	// Best effort: Jellyfin also ends an encoding which nobody asks for.
	_ = e.jf.StopEncoding(context.Background(), e.deviceID, e.playSessionID)
}

// hlsStream is a session played as HLS, whose playlists and segments are passed through.
type hlsStream struct{ encoding }

// Close implements State.
func (h *hlsStream) Close() { h.stop() }

func (h *hlsStream) sameStream(other State) bool {
	o, ok := other.(*hlsStream)
	return ok && o.signature == h.signature
}

// dashStream is a session played as DASH, split from Jellyfin's HLS.
type dashStream struct {
	encoding
	cache    *segmentCache
	itemID   string
	mpd      []byte
	init     assetRef
	segments []segment

	ctx    context.Context // ends with the stream
	cancel context.CancelFunc

	mu     sync.Mutex
	tracks *initTracks
}

// Close implements State.
func (d *dashStream) Close() {
	d.cancel()
	d.cache.drop(d)
	d.stop()
}

func (d *dashStream) sameStream(other State) bool {
	o, ok := other.(*dashStream)
	return ok && o.signature == d.signature
}

type initTracks struct {
	video, audio     []byte
	videoID, audioID uint32 // audioID is 0 if there is no audio
}

// read is the body of a successful answer, within a limit.
func read(res *http.Response, limit int64) ([]byte, error) {
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return nil, fmt.Errorf("HTTP %d", res.StatusCode)
	}
	var data []byte
	var err error
	if n := res.ContentLength; n >= 0 && n <= limit {
		data = make([]byte, n)
		_, err = io.ReadFull(res.Body, data)
	} else if n < 0 {
		data, err = io.ReadAll(io.LimitReader(res.Body, limit+1))
		data = bytes.Clone(data) // ReadAll leaves room to spare, which the cache would not count
	} else {
		err = errTooLarge
	}
	if err == nil && int64(len(data)) > limit {
		err = errTooLarge
	}
	return data, err
}

func (d *dashStream) fetch(ctx context.Context, index int, ref assetRef) ([]byte, error) {
	return d.cache.get(ctx, segmentKey{d, index}, func(ctx context.Context) ([]byte, error) {
		res, err := d.jf.Stream(ctx, d.itemID, ref.path, ref.query)
		if err != nil {
			return nil, err
		}
		defer res.Body.Close()
		data, err := read(res, maxSegment)
		if err == nil && len(data) == 0 {
			err = errors.New("0 bytes")
		}
		if err != nil {
			return nil, fmt.Errorf("Jellyfin fMP4 segment %d failed: %w", index, err)
		}
		return data, nil
	})
}

// split returns the init segments of the two tracks, asking Jellyfin for theirs the first time. They are
// kept, as asking again could restart the transcoding from the beginning.
func (d *dashStream) split(ctx context.Context) (*initTracks, error) {
	d.mu.Lock()
	tracks := d.tracks
	d.mu.Unlock()
	if tracks != nil {
		return tracks, nil
	}
	raw, err := d.fetch(ctx, initIndex, d.init)
	if err != nil {
		return nil, err
	}
	video, videoID, ok := splitInit(raw, "vide")
	if !ok {
		return nil, errors.New("no video track in Jellyfin's fMP4 init")
	}
	tracks = &initTracks{video: video, videoID: videoID}
	tracks.audio, tracks.audioID, _ = splitInit(raw, "soun")
	d.mu.Lock()
	d.tracks = tracks
	d.mu.Unlock()
	return tracks, nil
}

const (
	playlistType = "application/vnd.apple.mpegurl; charset=utf-8"
	dashType     = "application/dash+xml; charset=utf-8"
)

func sendBody(w http.ResponseWriter, contentType, cacheControl string, parts ...[]byte) error {
	size := 0
	for _, part := range parts {
		size += len(part)
	}
	h := w.Header()
	h.Set("Content-Type", contentType)
	h.Set("Content-Length", strconv.Itoa(size))
	h.Set("Cache-Control", cacheControl)
	w.WriteHeader(http.StatusOK)
	for _, part := range parts {
		if _, err := w.Write(part); err != nil {
			break
		}
	}
	return nil
}

// starting is what the two ways of starting a stream have in common.
type starting struct {
	playItem
	tracks
	id, key, token string
	choice         *Choice // what was decided for this item, if anything was
	subtitle       *int    // the Jellyfin index of the subtitle to show
}

// begin looks up what is to be played and issues the token for its URLs. It reports false once it has
// answered.
func (p *Playback) begin(w http.ResponseWriter, r *plexapi.Request) (starting, bool, error) {
	var s starting
	found, ok, err := p.resolve(r)
	if err != nil {
		return s, false, err
	}
	if !ok {
		return s, false, fail(w, http.StatusNotFound, "Media item not found")
	}
	s.playItem, s.tracks = found, p.tracks(found)
	s.id = cmp.Or(r.SessionID, r.ClientID+"-"+found.ratingKey)
	s.key = Key(s.id)
	// After the wait on Jellyfin, or a URL could be issued which is never revoked.
	if s.token, ok = p.Sessions.AssetToken(s.id, found.item.ID, r.Token); !ok {
		return s, false, fail(w, http.StatusUnauthorized, "Unauthorized")
	}
	if s.tracks.subtitle != nil {
		s.subtitle = new(s.tracks.subtitle.Index)
	}
	if c, ok := p.Sessions.Chosen(s.id, r.ClientID, found.ratingKey); ok && c.RatingKey == found.ratingKey {
		s.choice = &c
		s.subtitle = cmp.Or(c.SubtitleStreamIndex, s.subtitle)
	}
	return s, true, nil
}

// started lists the session, once its stream is attached.
func (p *Playback) started(r *plexapi.Request, s starting, mode string, positionMs, durationMs int64) {
	p.Sessions.Playing(Activity{
		SessionID: s.id, RatingKey: s.ratingKey, ItemID: s.item.ID, Title: s.item.Name,
		ClientID: r.ClientID, Product: cmp.Or(r.Product, "Plex"), Platform: cmp.Or(r.Platform, "Unknown"),
		State: "playing", Mode: mode, PositionMs: positionMs, DurationMs: durationMs, Provisional: true,
	})
}

func (s starting) runTimeMs() int64 {
	return library.TicksToMs(cmp.Or(s.source.RunTimeTicks, s.item.RunTimeTicks))
}

// playlistOf fetches a playlist of an item. The status is that of a refusal by Jellyfin, and otherwise 0.
func (p *Playback) playlistOf(ctx context.Context, id, name string, params url.Values) (string, int, error) {
	res, err := p.Jellyfin.Stream(ctx, id, name, params.Encode())
	if err != nil {
		return "", 0, err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return "", res.StatusCode, fmt.Errorf("Jellyfin %s failed: HTTP %d", name, res.StatusCode)
	}
	data, err := read(res, maxPlaylist)
	if err != nil {
		return "", 0, err
	}
	return string(data), 0, nil
}

// streamParams are what both kinds of stream ask Jellyfin for.
func streamParams(s starting, deviceID, playSessionID, videoCodecs, audioCodecs string, breakOnNonKey bool,
	videoBitrate int) url.Values {
	return url.Values{
		"MediaSourceId": {cmp.Or(s.source.ID, s.item.ID)}, "DeviceId": {deviceID}, "PlaySessionId": {playSessionID},
		"VideoCodec": {videoCodecs}, "AudioCodec": {audioCodecs}, "SegmentContainer": {"mp4"}, "MinSegments": {"1"},
		"BreakOnNonKeyFrames": {strconv.FormatBool(breakOnNonKey)}, "TranscodingMaxAudioChannels": {"6"},
		"VideoBitrate": {strconv.Itoa(videoBitrate)}, "AudioBitrate": {"384000"},
	}
}

const playlistTimeout = 2 * time.Minute

func (p *Playback) startHLS(w http.ResponseWriter, r *plexapi.Request) error {
	s, ok, err := p.begin(w, r)
	if !ok {
		return err
	}
	var d Decision
	if s.choice != nil && s.choice.Decision.TargetProtocol == HLS {
		d = s.choice.Decision
	} else {
		d = p.decisionFor(r, s.playItem, s.tracks, HLS, "videoBitrate", "maxVideoBitrate")
	}
	subtitles, _ := param(r, "subtitles")
	burn := d.BurnSubtitles || strings.EqualFold(subtitles, "burn")
	offset, _ := param(r, "offset")
	bitrate, present := param(r, "videoBitrate")
	if !present {
		bitrate = "12000"
	}

	deviceID, playSessionID := "j2p-"+Key(r.ClientID), "j2p-"+s.key
	videoCodecs, audioCodecs := "h264,hevc", "aac,ac3,eac3"
	if burn {
		videoCodecs, audioCodecs = "h264", "aac"
	}
	params := streamParams(s, deviceID, playSessionID, videoCodecs, audioCodecs, burn,
		cmp.Or(parseInt(bitrate), 12000)*1000)
	if s.tracks.audio != nil {
		params.Set("AudioStreamIndex", strconv.Itoa(s.tracks.audio.Index))
	}
	if s.subtitle != nil && *s.subtitle >= 0 {
		method := "Hls"
		if burn {
			method = "Encode"
		}
		params.Set("SubtitleStreamIndex", strconv.Itoa(*s.subtitle))
		params.Set("SubtitleMethod", method)
	}

	ctx, cancel := context.WithTimeout(r.Context(), playlistTimeout)
	defer cancel()
	master, status, err := p.playlistOf(ctx, s.item.ID, "master.m3u8", params)
	if err != nil {
		p.Log.Warn("HLS start failed", "ratingKey", s.ratingKey, "err", sanitizeURLs(err.Error()))
		if status != 0 {
			return fail(w, status, "Jellyfin HLS master failed")
		}
		return fail(w, http.StatusBadGateway, "Failed to start HLS stream")
	}
	stream := &hlsStream{encoding{p.Jellyfin, s.item.ID + "?" + params.Encode(), deviceID, playSessionID, r.ClientID}}
	if !p.Sessions.Attach(s.token, stream) {
		return fail(w, http.StatusNotFound, "Transcode session not found")
	}
	p.started(r, s, HLS, int64(parseInt(offset))*1000, s.runTimeMs())
	return sendBody(w, playlistType, "no-cache", []byte(p.rewritePlaylist(master, s.token, s.item.ID, "")))
}

func (p *Playback) startDASH(w http.ResponseWriter, r *plexapi.Request) error {
	s, ok, err := p.begin(w, r)
	if !ok {
		return err
	}
	var video, audio jellyfin.Stream
	if s.tracks.video != nil {
		video = *s.tracks.video
	}
	if s.tracks.audio != nil {
		audio = *s.tracks.audio
	}
	var d Decision
	var audioIndex *int
	if s.tracks.audio != nil {
		audioIndex = new(audio.Index)
	}
	if s.choice != nil {
		d = s.choice.Decision
		audioIndex = cmp.Or(s.choice.AudioStreamIndex, audioIndex)
	} else {
		d = p.decisionFor(r, s.playItem, s.tracks, DASH, "videoBitrate", "maxVideoBitrate")
	}
	burn := d.BurnSubtitles && s.subtitle != nil && *s.subtitle >= 0
	transcodeVideo := burn || d.VideoDecision == Transcode
	transcodeAudio := burn || d.AudioDecision == Transcode
	limit, _ := param(r, "videoBitrate", "maxVideoBitrate")
	videoBitrate := min(max(cmp.Or(parseInt(limit), 12000)*1000, 1_500_000), 20_000_000)

	number := func(i *int) int {
		if i == nil {
			return -1
		}
		return *i
	}
	// The manifest holds the token, so another token must not reuse it.
	signature := fmt.Sprintf("jfdash:%s:%s:%t:%t:%t:%d:%d:%d", s.token, s.item.ID, transcodeVideo, transcodeAudio,
		burn, number(audioIndex), number(s.subtitle), videoBitrate)
	if a, ok := p.Sessions.Asset(s.token); ok {
		if held, ok := a.State.(*dashStream); ok && held.signature == signature {
			return sendBody(w, dashType, "no-cache", held.mpd)
		}
	}

	deviceID := "j2p-dash-" + s.key
	videoCodecs, audioCodecs := "h264,hevc", "copy"
	if transcodeVideo {
		videoCodecs = "h264"
	}
	if transcodeAudio {
		audioCodecs = "aac"
	}
	params := streamParams(s, deviceID, deviceID, videoCodecs, audioCodecs, transcodeVideo, videoBitrate)
	if audioIndex != nil {
		params.Set("AudioStreamIndex", strconv.Itoa(*audioIndex))
	}
	if burn {
		params.Set("SubtitleStreamIndex", strconv.Itoa(*s.subtitle))
		params.Set("SubtitleMethod", "Encode")
	}

	ctx, cancel := context.WithTimeout(r.Context(), playlistTimeout)
	defer cancel()
	// One after the other: asked at once, Jellyfin can fail the first transcode it is ever asked for, as both
	// requests create its marker file.
	master, status, err := p.playlistOf(ctx, s.item.ID, "master.m3u8", params)
	var main string
	if err == nil || status != 0 { // a refused master is done without, but not an unreachable one
		main, status, err = p.playlistOf(ctx, s.item.ID, "main.m3u8", params)
	}
	var init assetRef
	var segments []segment
	if err == nil {
		init, segments, err = parsePlaylist(main)
	}
	if err != nil {
		p.Log.Warn("Failed to start Jellyfin fMP4 DASH session", "sessionId", s.key, "err", sanitizeURLs(err.Error()))
		if status != 0 {
			return fail(w, status, "Jellyfin HLS playlist failed")
		}
		return fail(w, http.StatusBadGateway, "Failed to start DASH stream")
	}
	if init.path == "" || len(segments) == 0 {
		return fail(w, http.StatusBadGateway, "Empty Jellyfin fMP4 playlist")
	}

	videoCodec, audioCodec := library.NormalizeVideoCodec(video.Codec), library.NormalizeAudioCodec(audio.Codec)
	videoString, audioString := masterCodecs(master)
	if videoString == "" {
		videoString = "hvc1.1.6.L120.90"
		if transcodeVideo || videoCodec != "hevc" {
			videoString = "avc1.640028"
		}
	}
	if audioString == "" {
		audioString = "mp4a.40.2"
		if !transcodeAudio && audioCodec == "ac3" {
			audioString = "ac-3"
		}
		if !transcodeAudio && audioCodec == "eac3" {
			audioString = "ec-3"
		}
	}
	deref := func(i *int, otherwise int) int {
		if i == nil {
			return otherwise
		}
		return *i
	}
	m := manifest{
		sessionID: s.token, durationMs: cmp.Or(s.runTimeMs(), 600_000), segments: segments,
		width: cmp.Or(video.Width, 1920), height: cmp.Or(video.Height, 1080),
		videoCodec: videoString, audioCodec: audioString, hasAudio: s.tracks.audio != nil,
		audioChannels: min(deref(audio.Channels, 2), 6), audioSampleRate: deref(audio.SampleRate, 48000),
		videoBitrate: deref(s.source.Bitrate, 6_000_000), audioBitrate: cmp.Or(audio.BitRate, 192_000),
	}
	if transcodeVideo {
		m.videoBitrate = videoBitrate
	}
	if transcodeAudio {
		m.audioSampleRate, m.audioBitrate = 48000, 256_000
	}

	stream := &dashStream{
		encoding: encoding{p.Jellyfin, signature, deviceID, deviceID, r.ClientID},
		cache:    p.segments, itemID: s.item.ID, mpd: m.mpd(), init: init, segments: segments,
	}
	stream.ctx, stream.cancel = context.WithCancel(context.Background())
	if !p.Sessions.Attach(s.token, stream) {
		return fail(w, http.StatusNotFound, "Transcode session not found")
	}
	p.Log.Info("Started Jellyfin fMP4 split-DASH session", "sessionId", s.key, "title", s.item.Name,
		"burnSub", burn, "transcodeVideo", transcodeVideo, "transcodeAudio", transcodeAudio,
		"segments", len(segments), "videoCodecStr", videoString, "audioCodecStr", audioString)
	p.started(r, s, DASH, 0, m.durationMs)
	return sendBody(w, dashType, "no-cache", stream.mpd)
}

var (
	dashInitPath    = regexp.MustCompile(`^(\d+)/header$`)
	dashSegmentPath = regexp.MustCompile(`^(\d+)/(\d+)\.m4s$`)
)

// asset serves what a session's manifest or playlist refers to. It needs no Plex token: the path holds
// the session's own.
func (p *Playback) asset(w http.ResponseWriter, r *plexapi.Request) error {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		return fail(w, http.StatusMethodNotAllowed, "Method Not Allowed")
	}
	token, rest := r.Match[1], r.Match[2]
	// No real asset path needs percent-encoding, so refusing "%" covers every encoded separator.
	if strings.ContainsAny(rest, `%\`) || slices.ContainsFunc(strings.Split(rest, "/"), func(part string) bool {
		return part == "" || part == "." || part == ".."
	}) {
		return fail(w, http.StatusNotFound, "Not Found")
	}
	a, ok := p.Sessions.Asset(token)
	if !ok {
		return fail(w, http.StatusNotFound, "Transcode session not found")
	}

	if m := dashInitPath.FindStringSubmatch(rest); m != nil {
		return p.dashInit(w, r, a, m[1])
	}
	if m := dashSegmentPath.FindStringSubmatch(rest); m != nil {
		return p.dashSegment(w, r, a, m[1], m[2])
	}
	return p.hlsAsset(w, r, a, token, rest)
}

// The representation "1" is the audio; any other is the video.
func trackType(representation string) string {
	if representation == "1" {
		return "audio/mp4"
	}
	return "video/mp4"
}

func (p *Playback) dashInit(w http.ResponseWriter, r *plexapi.Request, a Asset, representation string) error {
	stream, ok := a.State.(*dashStream)
	if !ok {
		return fail(w, http.StatusNotFound, "DASH header not ready")
	}
	tracks, err := stream.split(r.Context())
	if err != nil {
		p.Log.Warn("DASH init error", "sessionId", a.Key, "repId", representation, "err", sanitizeURLs(err.Error()))
		return fail(w, http.StatusBadGateway, "DASH init failed")
	}
	data := tracks.video
	if representation == "1" {
		data = tracks.audio
	}
	if len(data) == 0 {
		return fail(w, http.StatusNotFound, "DASH header not ready")
	}
	return sendBody(w, trackType(representation), "public, max-age=300", data)
}

func (p *Playback) dashSegment(w http.ResponseWriter, r *plexapi.Request, a Asset, representation, number string) error {
	stream, ok := a.State.(*dashStream)
	if !ok {
		return fail(w, http.StatusNotFound, "DASH segment not ready")
	}
	failed := func(err error) error {
		p.Log.Warn("DASH segment error", "sessionId", a.Key, "repId", representation, "segNum", number,
			"err", sanitizeURLs(err.Error()))
		return fail(w, http.StatusBadGateway, "DASH segment failed")
	}
	tracks, err := stream.split(r.Context())
	if err != nil {
		return failed(err)
	}
	trackID := tracks.videoID
	if representation == "1" {
		trackID = tracks.audioID
	}
	if trackID == 0 {
		return fail(w, http.StatusNotFound, "DASH segment not ready")
	}
	n, err := strconv.Atoi(number)
	if err != nil || n >= len(stream.segments) {
		return failed(errors.New("segment out of range"))
	}
	raw, err := stream.fetch(r.Context(), n, stream.segments[n].assetRef)
	if err != nil {
		return failed(err)
	}
	parts, err := splitSegment(raw, trackID)
	if err != nil {
		return failed(err)
	}
	if len(parts) == 0 {
		return fail(w, http.StatusNotFound, "DASH segment not ready")
	}
	return sendBody(w, trackType(representation), "public, max-age=60", parts...)
}

func (p *Playback) hlsAsset(w http.ResponseWriter, r *plexapi.Request, a Asset, token, rest string) error {
	if _, ok := a.State.(*hlsStream); !ok || !isHLSAsset(rest) {
		return fail(w, http.StatusNotFound, "Transcode session not found")
	}
	params := make([][2]string, len(r.Query))
	for i, q := range r.Query {
		params[i] = [2]string{q.Name, q.Value}
	}
	query := canonicalQuery(params)
	if !hmac.Equal([]byte(r.Query.Get(signatureParam)), []byte(p.sign(token, a.ItemID, rest, query))) {
		return fail(w, http.StatusNotFound, "Transcode asset not found")
	}

	res, err := p.Jellyfin.Stream(r.Context(), a.ItemID, rest, query)
	if err != nil {
		p.Log.Debug("HLS asset proxy error", "sessionId", a.Key, "restPath", rest, "err", sanitizeURLs(err.Error()))
		return fail(w, http.StatusBadGateway, "Bad Gateway")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode > 299 {
		return fail(w, res.StatusCode, "Upstream HLS asset failed")
	}
	if strings.HasSuffix(rest, ".m3u8") {
		data, err := read(res, maxPlaylist)
		if err != nil {
			return fail(w, http.StatusBadGateway, "Bad Gateway")
		}
		subDir := rest[:strings.LastIndex(rest, "/")+1]
		return sendBody(w, playlistType, "no-cache", []byte(p.rewritePlaylist(string(data), token, a.ItemID, subDir)))
	}

	fallback := "video/mp4"
	if strings.HasSuffix(rest, ".ts") {
		fallback = "video/mp2t"
	}
	h := w.Header()
	h.Set("Content-Type", cmp.Or(res.Header.Get("Content-Type"), fallback))
	if length := res.Header.Get("Content-Length"); length != "" {
		h.Set("Content-Length", length)
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return nil
	}
	if _, err := io.Copy(w, res.Body); err != nil {
		// Dropping the connection is what tells the client that it did not get everything.
		panic(http.ErrAbortHandler)
	}
	return nil
}
