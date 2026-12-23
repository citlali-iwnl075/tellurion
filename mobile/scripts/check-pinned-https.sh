#!/bin/bash
# iOS refuses a self-signed certificate (error -1200) even when the app has checked its fingerprint, unless
# Info.plist lists the address. Connect from an iPad simulator with the app's own entry, then without it: the first
# must work and the second must fail, or this check proves nothing. macOS itself does not enforce the rule.
# Usage: check-pinned-https.sh <Info.plist of the app>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
plist=$1
work=$(mktemp -d)
address=100.101.1.1 # a Tailscale address that only exists on this disposable host
sudo ifconfig lo0 alias $address
openssl req -x509 -newkey rsa:2048 -nodes -sha256 -days 1095 -subj "/CN=Tellurion" -keyout "$work/key.pem" -out "$work/cert.pem" 2>/dev/null
openssl s_server -accept 43821 -key "$work/key.pem" -cert "$work/cert.pem" -www -quiet >/dev/null 2>&1 &
server=$!
trap 'kill $server 2>/dev/null || true; sudo ifconfig lo0 -alias $address; rm -rf "$work"' EXIT
pin=$(openssl x509 -in "$work/cert.pem" -outform der | shasum -a 256 | cut -c1-32)
sed -e "s#CommandLine.arguments\[1\]#\"https://$address:43821/\"#" -e "s#CommandLine.arguments\[2\]#\"$pin\"#" "$here/pinned/main.swift" > "$work/main.swift"
swiftc -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -target arm64-apple-ios17.0-simulator "$work/main.swift" -o "$work/Check"
ipad=$(xcrun simctl list devices available | grep -m1 '^ *iPad' | grep -oE '[0-9A-F-]{36}')
xcrun simctl bootstatus "$ipad" -b >/dev/null

try() { # <with|without>
  local app="$work/$1.app" id="app.tellurion.check.$1"
  mkdir "$app"
  cp "$work/Check" "$app/Check"
  plutil -create xml1 "$app/Info.plist"
  local pair
  for pair in CFBundleExecutable=Check CFBundleIdentifier="$id" CFBundleName=Check CFBundlePackageType=APPL \
    CFBundleShortVersionString=1 CFBundleVersion=1 MinimumOSVersion=17.0; do
    plutil -insert "${pair%%=*}" -string "${pair#*=}" "$app/Info.plist"
  done
  plutil -insert UIDeviceFamily -json '[1,2]' "$app/Info.plist"
  if [ "$1" = with ]; then
    plutil -insert NSAppTransportSecurity -json "$(plutil -extract NSAppTransportSecurity json -o - "$plist")" "$app/Info.plist"
  fi
  codesign -s - -f "$app" 2>/dev/null
  xcrun simctl install "$ipad" "$app"
  # The first launches after a cold start can take more than a minute.
  for _ in 1 2 3; do
    perl -e 'alarm 90; exec @ARGV' xcrun simctl launch --console-pty "$ipad" "$id" >"$work/out" 2>&1 || true
    if grep -oE 'OK|FAILED -?[0-9]+' "$work/out"; then return; fi
  done
  echo "no answer"
}
with=$(try with)
without=$(try without)
echo "with the app's Info.plist: $with; without the exception: $without"
[ "$with" = OK ] && [ "$without" = "FAILED -1200" ]
