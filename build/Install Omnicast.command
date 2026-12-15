#!/bin/bash
# Install Omnicast from this disk image.
# Copies Omnicast.app to /Applications, replaces an older copy,
# removes the download quarantine flag, and opens the app.

APP_NAME="Omnicast.app"
DEST="/Applications/$APP_NAME"
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$HERE/$APP_NAME"
USED_SUDO=0

# Remove the download flag from this helper too, if the mounted disk image allows it.
xattr -dr com.apple.quarantine "$0" 2>/dev/null || true

finish() {
  echo
  echo "$1"
  echo
  read -r -p "Press Return to close this window..." _
}

if [ ! -d "$SRC" ]; then
  finish "Could not find $APP_NAME next to this installer."
  exit 1
fi

echo "Installing Omnicast"
echo
if pgrep -x "Omnicast" >/dev/null 2>&1; then
  echo "Closing the running copy of Omnicast..."
  pkill -x "Omnicast" 2>/dev/null || true
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    pgrep -x "Omnicast" >/dev/null 2>&1 || break
    sleep 0.4
  done
fi
if [ -d "$DEST" ]; then
  echo "An older copy of Omnicast is in /Applications. It will be replaced."
else
  echo "Copying Omnicast to /Applications..."
fi

if [ -w /Applications ] && rm -rf "$DEST" 2>/dev/null && cp -R "$SRC" "$DEST" 2>/dev/null; then
  echo "Copied Omnicast.app to /Applications."
else
  echo "Administrator permission is needed to write to /Applications."
  echo "Type your Mac password when asked. The password is not shown."
  if sudo -v && sudo rm -rf "$DEST" && sudo cp -R "$SRC" "$DEST"; then
    USED_SUDO=1
    echo "Copied Omnicast.app to /Applications."
  else
    finish "Could not copy Omnicast.app to /Applications. Nothing was changed."
    exit 1
  fi
fi

echo "Removing the download quarantine flag..."
if [ "$USED_SUDO" = "1" ]; then
  sudo xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
else
  xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
fi
echo "Removed the download quarantine flag."

echo "Checking the app signature..."
if codesign --verify --deep --strict "$DEST" >/dev/null 2>&1; then
  echo "The app signature check passed."
  echo "Removing the download quarantine flag again..."
  if [ "$USED_SUDO" = "1" ]; then
    sudo xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
  else
    xattr -dr com.apple.quarantine "$DEST" 2>/dev/null || true
  fi
  echo "Removed the download quarantine flag again."
else
  echo "The app signature check did not pass."
fi

echo "Opening Omnicast..."
if ! open "$DEST"; then
  finish "Omnicast is in /Applications, but it could not be opened automatically."
  exit 1
fi

finish "Done. Omnicast is installed and open. You can close this window."
