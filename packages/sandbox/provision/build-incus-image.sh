#!/usr/bin/env bash
# Builds the image every sandbox starts from, and publishes it under the alias the factory looks for.
# Run it on the Incus host, as a user who may manage Incus: once at install, and again after base.sh changes to save the
# factory's own snapshot build the download.
#
#   build-incus-image.sh [--vm] [--alias NAME]
set -euo pipefail
# incus reads configuration from any stdin that is not a terminal, and would wait on an open one for good.
exec </dev/null

SOURCE_IMAGE=${FACTORY_IMAGE_SOURCE:-images:debian/12}
NODE_VERSION=24.24.0
NODE_SHA256=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17
NODE_URL=https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-x64.tar.xz
# The build needs the open internet, so it never runs on the sandboxes' own bridge.
NETWORK=${FACTORY_BUILD_NETWORK:-factorybuild0}
POOL=${FACTORY_INCUS_POOL:-factory}
HERE=$(cd "$(dirname "$0")" && pwd)

log() { printf 'image: %s\n' "$*" >&2; }
fail() {
	log "$*"
	exit 1
}

type_args=()
alias=factory-base
named=
while [ $# -gt 0 ]; do
	case "$1" in
	--vm)
		type_args=(--vm)
		alias=factory-base-vm
		;;
	--alias)
		[ $# -ge 2 ] || fail "--alias needs a name"
		named=$2
		shift
		;;
	*) fail "usage: build-incus-image.sh [--vm] [--alias NAME]" ;;
	esac
	shift
done
alias=${named:-$alias}

command -v incus >/dev/null || fail "incus is not on PATH"
[ "$(uname -m)" = x86_64 ] || fail "base.sh pins x86-64 builds of the agents, and this host is $(uname -m)"
incus network show "$NETWORK" --project default >/dev/null 2>&1 || fail "no network $NETWORK; run deploy/incus/setup.sh apply first"

builder=factory-image-$$
cleanup() { incus delete --force "$builder" --project default >/dev/null 2>&1 || true; }
trap cleanup EXIT
in_builder() { incus exec "$builder" --project default -- "$@"; }

log "launch $builder from $SOURCE_IMAGE"
incus launch "$SOURCE_IMAGE" "$builder" --project default "${type_args[@]}" --storage "$POOL" --network "$NETWORK" -c limits.cpu=4 -c limits.memory=4GiB >&2
for _ in $(seq 1 90); do
	in_builder getent hosts deb.debian.org >/dev/null 2>&1 && break
	sleep 1
done
in_builder getent hosts deb.debian.org >/dev/null || fail "$builder has no network after 90 s"

# Clones may share a machine-id, which networkd would otherwise put in its DHCP client id, and two sandboxes would then
# fight over one lease. The bridge knows each by its MAC address. A VM's card is not named eth0, so this matches by type.
in_builder sh -c 'printf "[Match]\nType=ether\n\n[Network]\nDHCP=ipv4\n\n[DHCPv4]\nClientIdentifier=mac\nUseDomains=true\n" >/etc/systemd/network/10-factory.network'

# A VM has its address half a second before its DNS answers, and takes commands as soon as its agent runs. So the agent
# waits for DNS. A sandbox that may reach nothing has only the loopback device, and does not wait.
if [ "${#type_args[@]}" -gt 0 ]; then
	in_builder sh -c 'mkdir -p /etc/systemd/system/incus-agent.service.d && cat >/etc/systemd/system/incus-agent.service.d/factory.conf' <<'UNIT'
[Service]
ExecStartPre=/bin/bash -c 'for try in {1..100}; do { [ "$$(ls /sys/class/net)" = lo ] || getent ahostsv4 llm.factory.internal >/dev/null; } && break; sleep 0.1; done'
UNIT
fi

log "install Node.js $NODE_VERSION"
in_builder sh -c 'export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq --no-install-recommends ca-certificates curl git sudo xz-utils' >&2
in_builder bash -euc '
	# As download() in base.sh, which is not here yet: a crawling connection is dropped, and the next goes on from its byte.
	for floor in 300000 300000 300000 300000 300000 1; do
		curl -fsSL --proto =https --continue-at - --speed-limit "$floor" --speed-time 8 -o /tmp/node.tar.xz "$1" && break
	done
	echo "$2  /tmp/node.tar.xz" | sha256sum -c --quiet
	tar -xJf /tmp/node.tar.xz -C /usr/local --strip-components=1 --no-same-owner
	rm /tmp/node.tar.xz
' node-install "$NODE_URL" "$NODE_SHA256" >&2

log "provision with base.sh"
incus file push --project default --create-dirs --mode 0644 "$HERE/base.sh" "$builder/opt/factory/base.sh" >&2
in_builder bash /opt/factory/base.sh install
in_builder bash /opt/factory/base.sh verify

# Each clone must get its own identity, and its own DHCP lease with it.
in_builder sh -c 'truncate -s 0 /etc/machine-id; rm -f /var/lib/dbus/machine-id /etc/ssh/ssh_host_*; apt-get clean; rm -rf /tmp/* /var/tmp/*' >&2
incus stop "$builder" --project default >&2
log "publish as $alias"
incus publish "$builder" --project default --alias "$alias" --reuse description="Marshal Factory base, $(sha256sum "$HERE/base.sh" | cut -c1-12)" >&2
log "$alias is ready"
