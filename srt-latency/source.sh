#!/bin/sh
# The test stream: 75 s of 1080p30 at 6 Mbps with a clock, plus a tone, as
# MPEG-TS. Needs an ffmpeg with libsrt and drawtext (Homebrew: ffmpeg-full).
FFMPEG=${FFMPEG:-/opt/homebrew/opt/ffmpeg-full/bin/ffmpeg}
cd "$(dirname "$0")"
"$FFMPEG" -hide_banner -loglevel error -y \
  -f lavfi -i "testsrc2=size=1920x1080:rate=30" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 75 \
  -vf "drawtext=text='%{pts\:hms}':fontsize=96:fontcolor=white:box=1:boxcolor=black:x=40:y=40" \
  -c:v libx264 -preset veryfast -b:v 6M -maxrate 6M -bufsize 3M -g 60 -keyint_min 60 -sc_threshold 0 \
  -pix_fmt yuv420p -c:a aac -b:a 128k -f mpegts source.mpegts
