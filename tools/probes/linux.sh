#!/bin/sh
# Runs the probes on Linux (the reference OS) in a node:22 container: pi is installed from npm inside the container,
# results are merged into results/linux.json. Usage: ./linux.sh [--only S8,S9]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
mkdir -p "$here/results"
docker run --rm --init -v "$here":/src:ro -v "$here/results":/out node:22 bash -c '
  set -e
  mkdir /work && cd /src && tar --exclude=node_modules --exclude=results -cf - . | tar -xf - -C /work
  cd /work && mkdir -p results && if [ -f /out/linux.json ]; then cp /out/linux.json results/; fi
  npm install --no-audit --no-fund --no-package-lock --loglevel=error >/dev/null
  node --experimental-strip-types --no-warnings src/run.ts "$@"
  cp results/linux.json /out/linux.json
' bash "$@"
