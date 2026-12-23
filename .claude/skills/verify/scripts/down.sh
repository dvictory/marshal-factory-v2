#!/bin/sh
# Stops what up.sh started for the current run and removes its database. Keeps the evidence and logs.
set -u
. "$(dirname "$0")/lib.sh"
require_run

for name in web workflows; do
  pidfile="$RUN_DIR/$name.pid"
  if alive "$pidfile"; then
    kill -s TERM -- "-$(cat "$pidfile")" 2>/dev/null || kill -TERM "$(cat "$pidfile")"
    for _ in 1 2 3 4 5; do alive "$pidfile" || break; sleep 1; done
    alive "$pidfile" && kill -s KILL -- "-$(cat "$pidfile")" 2>/dev/null
    echo "verify: stopped $name"
  fi
  rm -f "$pidfile"
  [ "$(uname -s)" != Darwin ] || launchctl bootout "gui/$(id -u)/$(launchd_label "$name")" 2>/dev/null || true
done

# The driver detaches from the task run that started it, so it outlives both process groups. Its path names this run.
stray=$(pgrep -f "$FACTORY_LOCAL_SANDBOX_ROOT/" || true)
if [ -n "$stray" ]; then
  kill -TERM $stray 2>/dev/null
  sleep 1
  kill -KILL $(pgrep -f "$FACTORY_LOCAL_SANDBOX_ROOT/" || true) 2>/dev/null
  echo "verify: stopped $(echo "$stray" | wc -w | tr -d ' ') sandbox processes"
fi
# A fixture under .verify/ (demo-seed.ts writes one) names the agents that replay it, which name no sandbox directory.
case "${FACTORY_LOCAL_FIXTURE:-}" in
  "$VERIFY_ROOT"/*) agents=$(pgrep -f "fake-acp.ts '?$FACTORY_LOCAL_FIXTURE" || true)
    [ -z "$agents" ] || { kill -TERM $agents 2>/dev/null; echo "verify: stopped $(echo "$agents" | wc -w | tr -d ' ') agents replaying $FACTORY_LOCAL_FIXTURE"; } ;;
esac
rm -rf "$FACTORY_LOCAL_SANDBOX_ROOT"

docker rm -f -v "$VERIFY_PG_CONTAINER" >/dev/null 2>&1 && echo "verify: removed $VERIFY_PG_CONTAINER"
rm -f "$RUN_DIR/owner.json"
[ "$(readlink "$VERIFY_ROOT/current" 2>/dev/null)" = "runs/$VERIFY_RUN_ID" ] && rm -f "$VERIFY_ROOT/current"
echo "verify: evidence kept in $RUN_DIR/evidence"
