#!/usr/bin/env bash
# Creates the factory's user and settings, and installs its systemd units. Run as root from a checkout in /opt/marshal-factory.
# Running it again installs newer units and leaves the settings alone. It starts nothing.
set -euo pipefail

APP_DIR=/opt/marshal-factory
CONFIG_DIR=/etc/marshal-factory
HERE=$(cd "$(dirname "$0")" && pwd)

die() {
	printf 'install: %s\n' "$*" >&2
	exit 1
}

[ "$(id -u)" = 0 ] || die "run as root"
[ "$(dirname "$HERE")" = "$APP_DIR" ] || die "the units run the checkout in $APP_DIR, and this one is $(dirname "$HERE")"
[ -x /usr/local/bin/bun ] || die "the units run /usr/local/bin/bun, which is missing; see deploy/README.md"

id -u factory >/dev/null 2>&1 || useradd --system --user-group --home-dir "$APP_DIR" --no-create-home --shell /usr/sbin/nologin factory

install -d -m 0750 -g factory "$CONFIG_DIR"
for template in "$HERE"/env/*.env; do
	target=$CONFIG_DIR/$(basename "$template")
	if [ -e "$target" ]; then
		echo "kept     $target"
		continue
	fi
	(
		umask 077
		while IFS= read -r line; do printf '%s\n' "${line/@GENERATE@/$(openssl rand -hex 32)}"; done <"$template" >"$target.new"
	)
	chgrp factory "$target.new"
	chmod 0640 "$target.new"
	mv "$target.new" "$target"
	echo "created  $target"
done

install -m 0644 "$HERE"/systemd/factory-*.service "$HERE"/systemd/factory-*.timer /etc/systemd/system/
systemctl daemon-reload

echo "Fill in the empty values in $CONFIG_DIR/factory.env and web.env, then:"
echo "  systemctl enable --now factory-web factory-worker factory-egress factory-reconcile.timer"
