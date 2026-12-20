#!/bin/sh
set -eu

while :
do
  if ! /usr/bin/pgrep -x "Google Chrome" >/dev/null 2>&1; then
    /usr/bin/open -a "Google Chrome"
  fi
  /bin/sleep 30
done
