#!/bin/sh
# Platform volumes (Fly.io, Railway, Render...) are mounted root-owned. Fix ownership of the
# data directory, then drop privileges so the app itself never runs as root.
set -e
DATA_DIR="${DATA_DIR:-/data}"
mkdir -p "$DATA_DIR"
chown -R node:node "$DATA_DIR"
exec su-exec node "$@"
