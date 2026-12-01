#!/bin/sh
# Builds "LoomClone Dev" (Debug) and launches it, replacing a running copy.
# Signed with the Apple account signed in to Xcode, so macOS keeps its screen,
# camera and microphone permissions across rebuilds. Used by `make run`.
set -eu

cd "$(dirname "$0")/.."

derived_data=build/dev

xcodegen generate --quiet
xcodebuild build \
    -project LoomClone.xcodeproj -scheme LoomClone -configuration Debug -destination 'platform=macOS' \
    -derivedDataPath "$derived_data" -quiet -allowProvisioningUpdates

osascript -e 'if application id "is.danny.loomclone.dev" is running then tell application id "is.danny.loomclone.dev" to quit'
while pgrep -qx "LoomClone Dev"; do sleep 0.2; done
# LaunchServices can briefly refuse (-600) while the old copy finishes quitting.
open "$derived_data/Build/Products/Debug/LoomClone Dev.app" || { sleep 1; open "$derived_data/Build/Products/Debug/LoomClone Dev.app"; }
echo "Launched LoomClone Dev"
