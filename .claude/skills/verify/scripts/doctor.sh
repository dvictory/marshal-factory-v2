#!/bin/sh
# Read-only. Answers whether the current run is worth driving. Exits 1 on any failed check.
set -u
. "$(dirname "$0")/lib.sh"
require_run
cd "$REPO_ROOT"

failed=0
check() {
  if eval "$2" >/dev/null 2>&1; then echo "ok    $1"; else echo "FAIL  $1"; failed=1; fi
}
owns_port() {
  pgid=$(cat "$1")
  if command -v ss >/dev/null; then ss -ltnpH "sport = :$2" | grep -o 'pid=[0-9]*' | cut -d= -f2; else lsof -nP -iTCP:"$2" -sTCP:LISTEN -t 2>/dev/null; fi | while read -r pid; do ps -o pgid= -p "$pid"; done | tr -d ' ' | grep -qx "$pgid"
}

echo "run   $VERIFY_RUN_ID ($RUN_DIR)"
check "postgres container $VERIFY_PG_CONTAINER is running" "docker exec $VERIFY_PG_CONTAINER pg_isready -U postgres -q"
check "migrations applied" "psql_run -Atc 'select 1 from jobs limit 0'"
check "queue worker process is alive" "alive '$RUN_DIR/workflows.pid'"
check "queue worker started" "grep -q 'worker started' '$RUN_DIR/logs/workflows.log'"
check "dashboard process is alive" "alive '$RUN_DIR/web.pid'"
check "dashboard owns :$VERIFY_WEB_PORT" "owns_port '$RUN_DIR/web.pid' $VERIFY_WEB_PORT"
check "/api/health answers 200 with db ok" "curl -sf $VERIFY_BASE_URL/api/health | grep -q '\"db\":\"ok\"'"
check "driver bundle is built" "test -f packages/driver/dist/driver.mjs"
check "owner session file exists" "test -s '$RUN_DIR/owner.json'"
check "owner is bound to octocat" "psql_run -Atc 'select github_login from owner_binding' | grep -qx octocat"

echo "tasks $(psql_run -Atc "select state || ' ' || count(*) from task_runs group by state order by state" 2>/dev/null | tr '\n' ' ')"

head=$(git rev-parse HEAD)
dirty=$(git status --porcelain | wc -l | tr -d ' ')
if [ "$head" != "$VERIFY_GIT_HEAD" ] || [ "$dirty" != "$VERIFY_GIT_DIRTY" ]; then
  echo "WARN  the build is from $VERIFY_GIT_HEAD with $VERIFY_GIT_DIRTY changed files; the tree is now $head with $dirty. Rebuild with down.sh then up.sh to verify the current code."
fi
exit $failed
