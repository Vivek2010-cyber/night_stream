#!/usr/bin/env bash
# Generates the tiny demo clips used by MOCK=1.
set -euo pipefail

cd "$(dirname "$0")/.."
mkdir -p test/fixtures

if ! command -v ffmpeg >/dev/null 2>&1; then
  echo "ffmpeg is required to generate fixtures" >&2
  exit 1
fi

ffmpeg -y -loglevel error \
  -f lavfi -i "testsrc2=size=1280x720:rate=30" \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" \
  -t 12 -c:v libx264 -preset veryfast -pix_fmt yuv420p -c:a aac -b:a 96k \
  test/fixtures/sample.mp4

ffmpeg -y -loglevel error \
  -f lavfi -i "testsrc2=size=1280x720" -frames:v 1 \
  test/fixtures/sample.jpg

ffmpeg -y -loglevel error \
  -f lavfi -i "sine=frequency=440:sample_rate=48000" -t 12 -c:a libmp3lame -b:a 128k \
  test/fixtures/sample.mp3

ls -lh test/fixtures
