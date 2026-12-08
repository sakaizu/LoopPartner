#!/bin/bash
set -eu

cd -- "$(dirname -- "$0")"
finish() {
  status=$?
  trap - EXIT
  rm -f install.sh
  printf '%s\n' "$status" > result.tmp
  mv result.tmp result
  exit "$status"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM

echo 'LoopPartner: installing Homebrew for YouTube import.'
/usr/bin/curl --fail --show-error --silent --location \
  https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh --output install.sh
/bin/bash install.sh
