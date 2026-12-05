#!/usr/bin/env bash
set -euo pipefail

tmpdir=$(mktemp -d)
trap 'rm -rf "$tmpdir"' EXIT

wget https://github.com/merdok/homebridge-webos-tv/archive/b7d7f2dc8eb35c24014fac59e6709e4e7680bd22.zip -O "$tmpdir/homebridge-webos-tv.zip"
unzip "$tmpdir/homebridge-webos-tv.zip" -d "$tmpdir/homebridge-webos-tv"

rm -rf vendor && mkdir vendor
mv "$tmpdir"/homebridge-webos-tv/*/lib/* vendor/
