#!/bin/sh
# Playwright's root-owned driver keeps its pipe; only Chromium drops privilege.
set -eu
profile=''
data="${SANDBOX_DATA_DIR:-}"

# A temp Playwright profile, or one persistent Coto profile. Nothing else.
take_profile() {
  candidate=$1
  case "$candidate" in
    /tmp/playwright_chromiumdev_profile-*)
      profile=$candidate
      return
      ;;
  esac
  case "$candidate" in
    *..*) return ;;
  esac
  leaf=${candidate##*/}
  parent=${candidate%/*}
  parent_leaf=${parent##*/}
  if [ "$parent_leaf" != "coto-profiles" ]; then
    return
  fi
  # Same shape as coto_profile_dir: ^[a-z0-9]+(?:-[a-z0-9]+)*$
  case "$leaf" in
    ''|*[!a-z0-9-]*|-*|*-|*--*) return ;;
  esac
  if [ -n "$data" ]; then
    case "$candidate" in
      "$data"/coto-profiles/"$leaf") profile=$candidate ;;
    esac
    return
  fi
  # Playwright replaces this process's environment, so SANDBOX_DATA_DIR is
  # often absent here. The directory name is still the one the service created.
  profile=$candidate
}

prev=''
for arg in "$@"; do
  if [ -n "$prev" ]; then
    take_profile "$arg"
    prev=''
    continue
  fi
  case "$arg" in
    --user-data-dir=*) take_profile "${arg#--user-data-dir=}" ;;
    --user-data-dir) prev=1 ;;
  esac
done

test -n "$profile"
test -d "$profile"
test -x "$CHROMIUM_BINARY"
# A previous driver crash must not leave another shopper's window on this display.
/usr/bin/pkill -KILL -u browser 2>/dev/null || true
/usr/bin/chown browser:browser "$profile"
# No API credential, database connection or model key enters Chromium's environment.
exec /usr/bin/env -i PATH=/usr/bin:/bin HOME="$profile" XDG_CONFIG_HOME="$profile/.config" DISPLAY="${DISPLAY:-:99}" \
  /usr/bin/setpriv --reuid=browser --regid=browser --init-groups --bounding-set=-all --no-new-privs \
  "$CHROMIUM_BINARY" "$@"
