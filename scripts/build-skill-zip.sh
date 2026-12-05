#!/bin/sh
# Package the claude.ai skill (claude-ai/ipvrent) as build/ipvrent-skill.zip for
# Settings - Capabilities - Skills - Upload. The archive holds the skill folder at its root.
set -eu

root=$(cd "$(dirname "$0")/.." && pwd)
out="$root/build/ipvrent-skill.zip"

command -v zip >/dev/null 2>&1 || { echo "zip is not installed" >&2; exit 1; }
mkdir -p "$root/build"
rm -f "$out"
cd "$root/claude-ai"
zip -q -r -X "$out" ipvrent
echo "$out"
