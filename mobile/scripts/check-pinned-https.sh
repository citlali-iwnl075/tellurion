#!/bin/bash
# macOS only. Apple's App Transport Security refuses a self-signed certificate even when the app has checked its
# fingerprint, unless Info.plist lists the address. Connect with the app's own Info.plist, then without the entry:
# the first must work and the second must fail, or this check proves nothing.
# Usage: check-pinned-https.sh <Info.plist>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
work=$(mktemp -d)
address=100.101.1.1 # a Tailscale address that only exists on this disposable host
sudo ifconfig lo0 alias $address
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 30 -subj "/CN=Tellurion" \
  -addext "subjectAltName=IP:$address" -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
openssl s_server -accept 43821 -key "$work/key.pem" -cert "$work/cert.pem" -www -quiet >/dev/null 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true; sudo ifconfig lo0 -alias $address; rm -rf "$work"' EXIT
pin=$(openssl x509 -in "$work/cert.pem" -outform der | shasum -a 256 | cut -c1-32)
sleep 2
cp "$1" "$work/with.plist"
cp "$1" "$work/without.plist"
plutil -remove NSAppTransportSecurity "$work/without.plist"
try() {
  swiftc "$here/pinned/main.swift" -o "$work/$1" -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$work/$1.plist"
  "$work/$1" "https://$address:43821/" "$pin" || true
}
with=$(try with)
without=$(try without)
echo "with the app's Info.plist: $with; without the exception: $without"
[ "$with" = OK ] && [ "$without" != OK ]
