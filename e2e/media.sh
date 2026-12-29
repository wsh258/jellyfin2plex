#!/bin/sh
# Generates the test library in /media with the ffmpeg which ships in the Jellyfin image.
# Every file is a test pattern with a tone, 30 seconds long, with a keyframe every 2 seconds.
set -eu

ff() {
  /usr/lib/jellyfin-ffmpeg/ffmpeg -hide_banner -loglevel error -nostdin -y "$@"
}
video="-f lavfi -i testsrc2=size=640x360:rate=25:duration=30"
audio="-f lavfi -i sine=frequency=440:sample_rate=48000:duration=30"
h264="-c:v libx264 -preset ultrafast -pix_fmt yuv420p -g 50"

mkdir -p "/media/movies/Direct" "/media/movies/Remux" "/media/movies/Legacy" \
  "/media/shows/Pattern Show/Season 01"

cat > /tmp/subs.srt <<'EOF'
1
00:00:01,000 --> 00:00:04,000
First test line

2
00:00:20,000 --> 00:00:24,000
Second test line
EOF

cat > /tmp/styled.ass <<'EOF'
[Script Info]
ScriptType: v4.00+

[V4+ Styles]
Format: Name, Fontname, Fontsize
Style: Default,Arial,20

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:02.00,0:00:05.00,Default,,0,0,0,,{\pos(100,100)}Styled\Ntest line
EOF

# MP4 with H.264 and AAC: every client can play it directly.
# shellcheck disable=SC2086
ff $video $audio $h264 -c:a aac -movflags +faststart "/media/movies/Direct/Direct.mp4"

# MKV with DTS audio: TV and web clients need the audio converted, the video can be copied.
# It carries an embedded ASS subtitle and has an SRT file beside it.
# shellcheck disable=SC2086
ff $video $audio -i /tmp/styled.ass $h264 -c:a dca -strict -2 -ac 2 -c:s ass \
  "/media/movies/Remux/Remux.mkv"
cp /tmp/subs.srt "/media/movies/Remux/Remux.en.srt"

# MPEG-4 Part 2 in AVI: the video itself has to be transcoded.
# shellcheck disable=SC2086
ff $video $audio -c:v mpeg4 -q:v 5 -g 50 -c:a libmp3lame "/media/movies/Legacy/Legacy.avi"

cp "/media/movies/Direct/Direct.mp4" "/media/shows/Pattern Show/Season 01/Pattern Show S01E01.mp4"
