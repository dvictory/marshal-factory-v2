#!/usr/bin/env bash
# Prepares Incus and ZFS for the factory's sandboxes.
#
#   setup.sh check    reads the host and says what is missing. Changes nothing.
#   setup.sh apply    creates what is missing. Never deletes or changes what is there.
#
# Settings, as environment variables:
#   FACTORY_ZFS_SOURCE       an empty disk or partition for the pool, such as /dev/disk/by-id/…. Its data is lost.
#                            Without it the pool is a file on the root disk, which is slower.
#   FACTORY_ZFS_SIZE         the size of that file. Default 200GiB.
#   FACTORY_BRIDGE_ADDRESS   the sandbox bridge's address and subnet. Default 10.77.0.1/22.
#   FACTORY_CONFIG_DIR       where the client certificate goes. Default /etc/marshal-factory.
#   FACTORY_USER             the user the factory runs as. Default factory.
set -euo pipefail
# incus reads configuration from any stdin that is not a terminal, and would wait on an open one for good.
exec </dev/null

POOL=${FACTORY_INCUS_POOL:-factory}
PROJECT=${FACTORY_INCUS_PROJECT:-factory}
BRIDGE=${FACTORY_INCUS_NETWORK:-factorybr0}
BUILD_BRIDGE=${FACTORY_BUILD_NETWORK:-factorybuild0}
ACL=factory-egress
BRIDGE_ADDRESS=${FACTORY_BRIDGE_ADDRESS:-10.77.0.1/22}
GATEWAY=${BRIDGE_ADDRESS%/*}
# Every name resolves to the gateway, and dnsmasq asks no other server, so DNS is no way out either. `local` makes it answer
# "no such record" for every type but A. Without it dnsmasq refuses them, and programs built on musl, such as the Codex and
# Grok CLIs, then fail the whole lookup.
BRIDGE_DNS=$(printf 'no-resolv\naddress=/#/%s\nlocal=/#/' "$GATEWAY")
ZFS_SOURCE=${FACTORY_ZFS_SOURCE:-}
ZFS_SIZE=${FACTORY_ZFS_SIZE:-200GiB}
CONFIG_DIR=${FACTORY_CONFIG_DIR:-/etc/marshal-factory}
FACTORY_USER=${FACTORY_USER:-factory}
CERT_NAME=marshal-factory
LISTEN=127.0.0.1:8443
ARC_LIMIT_BYTES=$((8 * 1024 * 1024 * 1024))

missing=0
ok() { printf 'ok       %s\n' "$*"; }
absent() {
	printf 'MISSING  %s\n' "$*"
	missing=1
}
warn() { printf 'warning  %s\n' "$*"; }
die() {
	printf 'setup: %s\n' "$*" >&2
	exit 1
}

have_pool() { incus storage show "$POOL" >/dev/null 2>&1; }
have_network() { incus network show "$1" --project default >/dev/null 2>&1; }
have_acl() { incus network acl show "$ACL" --project default >/dev/null 2>&1; }
have_project() { incus project show "$PROJECT" >/dev/null 2>&1; }
have_cert() { grep -qE "(^|,)$CERT_NAME(,|$)" <<<"$(incus config trust list --format csv)"; }
have_image() { grep -q "^$1," <<<"$(incus image alias list --project default --format csv)"; }
network_value() { incus network get "$BRIDGE" "$1" --project default; }
project_value() { incus project get "$PROJECT" "$1"; }

expect_value() {
	local what=$1 want=$2 got=$3
	if [ "$got" = "$want" ]; then ok "$what is $want"; else absent "$what is '${got}', want '$want'"; fi
}

need_tools() {
	command -v incus >/dev/null || die "incus is not installed: sudo apt install incus zfsutils-linux"
	command -v zpool >/dev/null || die "ZFS is not installed: sudo apt install zfsutils-linux"
	incus info >/dev/null 2>&1 || die "this user cannot reach Incus: run as root, or join the incus-admin group"
}

check() {
	need_tools
	ok "incus $(incus version | sed -n 's/^Server version: //p')"

	if have_pool; then
		expect_value "storage pool $POOL's driver" zfs "$(incus storage show "$POOL" | sed -n 's/^driver: //p')"
	else absent "storage pool $POOL"; fi

	if have_acl; then ok "network ACL $ACL"; else absent "network ACL $ACL"; fi
	if have_network "$BRIDGE"; then
		expect_value "$BRIDGE ipv4.address" "$BRIDGE_ADDRESS" "$(network_value ipv4.address)"
		expect_value "$BRIDGE ipv4.nat" false "$(network_value ipv4.nat)"
		expect_value "$BRIDGE ipv6.address" none "$(network_value ipv6.address)"
		expect_value "$BRIDGE security.acls" "$ACL" "$(network_value security.acls)"
		expect_value "$BRIDGE security.acls.default.egress.action" reject "$(network_value security.acls.default.egress.action)"
		expect_value "$BRIDGE security.acls.default.ingress.action" reject "$(network_value security.acls.default.ingress.action)"
		expect_value "$BRIDGE raw.dnsmasq" "$BRIDGE_DNS" "$(network_value raw.dnsmasq)"
	else absent "sandbox bridge $BRIDGE"; fi
	if have_network "$BUILD_BRIDGE"; then ok "image build bridge $BUILD_BRIDGE"; else absent "image build bridge $BUILD_BRIDGE"; fi

	if have_project; then
		expect_value "project $PROJECT restricted" true "$(project_value restricted)"
		expect_value "project $PROJECT restricted.networks.access" "$BRIDGE" "$(project_value restricted.networks.access)"
	else absent "project $PROJECT"; fi

	if have_cert; then ok "client certificate $CERT_NAME is trusted"; else absent "client certificate $CERT_NAME"; fi
	if [ -n "$(incus config get core.https_address)" ]; then ok "Incus listens on $(incus config get core.https_address)"; else absent "Incus HTTPS listener"; fi

	if have_image factory-base || have_image factory-base-vm; then ok "sandbox base image"; else absent "sandbox base image: run packages/sandbox/provision/build-incus-image.sh"; fi
	if [ -e /dev/kvm ]; then ok "/dev/kvm, so FACTORY_INCUS_INSTANCE_TYPE=virtual-machine can work"; else warn "no /dev/kvm: only containers can run"; fi

	local arc=0
	[ ! -r /sys/module/zfs/parameters/zfs_arc_max ] || arc=$(cat /sys/module/zfs/parameters/zfs_arc_max)
	if [ "$arc" = 0 ] || [ "$arc" -gt "$ARC_LIMIT_BYTES" ]; then warn "the ZFS cache may grow past 8 GiB, into the sandboxes' memory; see deploy/README.md"; fi
	if command -v docker >/dev/null; then warn "Docker sets the FORWARD policy to DROP, which can cut off $BUILD_BRIDGE; see deploy/README.md"; fi

	[ "$missing" = 0 ] || return 1
	echo "The host is ready."
}

apply() {
	[ "$(id -u)" = 0 ] || die "apply must run as root"
	need_tools
	[[ $BRIDGE_ADDRESS == */* ]] || die "FACTORY_BRIDGE_ADDRESS needs a subnet, such as 10.77.0.1/22"

	if ! have_pool; then
		if [ -n "$ZFS_SOURCE" ]; then
			[ -b "$ZFS_SOURCE" ] || die "$ZFS_SOURCE is not a block device"
			[ -z "$(wipefs --noheadings --parsable "$ZFS_SOURCE")" ] || die "$ZFS_SOURCE already holds data or a partition table; empty it yourself first if it is the right disk"
			incus storage create "$POOL" zfs source="$ZFS_SOURCE"
		else
			incus storage create "$POOL" zfs size="$ZFS_SIZE"
		fi
	fi

	# A sandbox may talk to the egress gateway and to nothing else, not even the host's other ports.
	if ! have_acl; then
		incus network acl create "$ACL" --project default
		incus network acl rule add "$ACL" egress action=allow protocol=tcp destination="$GATEWAY/32" destination_port=80,443 --project default
	fi
	have_network "$BRIDGE" || incus network create "$BRIDGE" --project default --type bridge \
		ipv4.address="$BRIDGE_ADDRESS" ipv4.nat=false ipv6.address=none \
		security.acls="$ACL" security.acls.default.egress.action=reject security.acls.default.ingress.action=reject \
		raw.dnsmasq="$BRIDGE_DNS"
	have_network "$BUILD_BRIDGE" || incus network create "$BUILD_BRIDGE" --project default --type bridge ipv4.address=auto ipv4.nat=true ipv6.address=none

	# The restrictions keep whoever holds the factory's certificate from mounting the host's disks or running a privileged container.
	have_project || incus project create "$PROJECT" -c features.images=false -c features.profiles=true -c features.storage.volumes=true \
		-c restricted=true -c restricted.snapshots=allow -c restricted.devices.nic=managed -c restricted.networks.access="$BRIDGE"

	local dir=$CONFIG_DIR/incus
	install -d -m 0750 "$CONFIG_DIR" "$dir"
	if [ ! -f "$dir/client.key" ]; then
		(umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-384 -nodes -days 3650 -subj "/CN=$CERT_NAME" -keyout "$dir/client.key" -out "$dir/client.crt" 2>/dev/null)
	fi
	have_cert || incus config trust add-certificate "$dir/client.crt" --name "$CERT_NAME" --restricted --projects "$PROJECT"
	[ -n "$(incus config get core.https_address)" ] || incus config set core.https_address "$LISTEN"
	install -m 0640 /var/lib/incus/server.crt "$dir/server.crt"
	if getent group "$FACTORY_USER" >/dev/null; then
		chgrp "$FACTORY_USER" "$CONFIG_DIR" "$dir" "$dir"/*
		chmod 0640 "$dir"/*
	else
		warn "no group $FACTORY_USER yet: run deploy/install.sh, then this again, so the factory can read $dir"
	fi

	echo "Applied. Next: packages/sandbox/provision/build-incus-image.sh, then setup.sh check."
}

case "${1:-}" in
check) check ;;
apply) apply ;;
*) die "usage: setup.sh check|apply" ;;
esac
