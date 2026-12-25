#!/usr/bin/env bash
# Provisions the factory's base sandbox snapshot on the image build-incus-image.sh makes. Its sha256 identifies the build,
# so any edit here, a pin bump included, builds a new snapshot.
set -euo pipefail

BUN_VERSION=1.5.0
CLAUDE_AGENT_ACP_VERSION=0.119.2
ACP_SDK_VERSION=2.15.0
CODEX_ACP_VERSION=2.12.1
GROK_VERSION=1.0.92
GROK_SHA256=add4d201dbf2c0bd6077a36feb55a76939de30bae48dbb06f16b2307d38ceacb
CURSOR_AGENT_VERSION=2026.11.22-e9042b2
CURSOR_AGENT_URL=https://downloads.cursor.com/lab/$CURSOR_AGENT_VERSION/linux/x64/agent-cli-package.tar.gz
CURSOR_AGENT_SHA256=7663b1c5d1b56e095ef8e23bef38d66df6cfd665c4873470214e0e411f0f97b3
CURSOR_AGENT_DIR=/opt/cursor-agent/$CURSOR_AGENT_VERSION
CHROME_HEADLESS_SHELL_VERSION=159.0.8154.59
CHROME_HEADLESS_SHELL_URL=https://storage.googleapis.com/chrome-for-testing-public/$CHROME_HEADLESS_SHELL_VERSION/linux64/chrome-headless-shell-linux64.zip
CHROME_HEADLESS_SHELL_SHA256=175781202ddace36fc99c5f7ea3d610bb43a6e0bebe318ac61fd4480b0d3f693
CHROME_HEADLESS_SHELL_DIR=/opt/chrome-headless-shell/$CHROME_HEADLESS_SHELL_VERSION
CHROME_HEADLESS_SHELL=/usr/local/bin/chrome-headless-shell
AGENT_BROWSER_VERSION=0.45.1
# What chrome-headless-shell links against (no missing library in ldd), and fonts for Latin, CJK and emoji.
BROWSER_PACKAGES=(libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 libdbus-1-3 libxkbcommon0 libxcomposite1 libxdamage1
	libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2 libatspi2.0-0 libx11-6 libxcb1 libxext6
	unzip fonts-liberation fonts-noto-color-emoji fonts-wqy-zenhei)
# Docker runs only in a virtual machine: a container sandbox may not start containers of its own.
DOCKER_VERSION=29.10.2
DOCKER_COMPOSE_VERSION=5.8.1
DOCKER_URL=https://download.docker.com/linux/debian/dists/bookworm/pool/stable/amd64
DOCKER_DEBS=(
	"containerd.io_2.4.3-1 c33a2fcf3d6bab55bf49567d0455dd463b8a0058eea71f45590261c03e0f1a14"
	"docker-ce_$DOCKER_VERSION-1 925975d8da0200d614bef652c25d72a4734077be4e24a28acceccc9c8c8776d8"
	"docker-ce-cli_$DOCKER_VERSION-1 a6e5b68281f6410909cb248cfd11d934a4824f2aa69763b32c580c7a6c12f16a"
	"docker-ce-rootless-extras_$DOCKER_VERSION-1 18d522e7f9ca11cdf539fdc7fca1b689f3aeb1c2ccfce59e69f62fbe0ae5d2d3"
	"docker-buildx-plugin_0.39.1-1 b49243d2b4ee56176c298c65a6766ce472a2186bc0c10ab9a5fb80e85f39b87c"
	"docker-compose-plugin_$DOCKER_COMPOSE_VERSION-1 cfb1c14e163b075f772f47c612ce703e8fc7d5db0bd827e1920ce35646f9b1a4"
)
# The driver stops these units by name when a turn or a command ends (packages/driver/src/bin/containers.ts).
DOCKER_UNIT=factory-docker
PSTACK_VERSION=0.9.188
PSTACK_SHA=843f044e93e711ab78a4dbbf617570ca0873f676
PSTACK_REPO=https://github.com/michael-denyer/pstack-claude.git
# The agents' skills: poteto-mode, the workflows it routes a single unattended turn to, and the principles it links to by name.
# The driver's Claude skill filter names the same set (packages/driver/src/bin/harness.ts).
PSTACK_SKILLS=(poteto-mode how why tdd architect figure-it-out fix-ci fix-merge-conflicts unslop deslop no-comments technical-writing
	typescript-best-practices show-me-your-work
	principle-attack-the-premise principle-boundary-discipline principle-build-the-lever principle-encode-lessons-in-structure
	principle-exhaust-the-design-space principle-experience-first principle-explain-the-number principle-fix-root-causes
	principle-foundational-thinking principle-guard-the-context-window principle-laziness-protocol principle-make-operations-idempotent
	principle-migrate-callers-then-delete-legacy-apis principle-minimize-reader-load principle-model-the-domain
	principle-never-block-on-the-human principle-outcome-oriented-execution principle-prove-it-works
	principle-redesign-from-first-principles principle-separate-before-serializing-shared-state principle-sequence-verifiable-units
	principle-subtract-before-you-add principle-test-behavior-not-implementation principle-type-system-discipline)
NODE_MAJOR_MIN=22
RUNNER=runner
FACTORY_DIR=/opt/factory
PSTACK_DIR=$FACTORY_DIR/pstack
PSTACK_PLUGIN=$PSTACK_DIR/plugins/pstack
FACTORY_PLUGIN=$FACTORY_DIR/skills
WORKSPACE_DIR=/workspace
AGENT_TASKS=4096
AGENT_FILE_BYTES=1073741824
AGENT_OPEN_FILES=8192
# Incus slows a container down from 90% of its memory limit, and without swap a process there stalls instead of dying.
# earlyoom ends the largest one before that: SIGTERM below 15% free, SIGKILL below 11%.
MEMORY_GUARD_ARGS="-r 0 -m 15,11 -s 100,100"
# .codex holds an installation_id that every job would share.
AGENT_HOME_STATE=(.codex .grok .cursor .config/cursor .cache/cursor-compile-cache .agent-browser)

log() { printf 'base: %s\n' "$*" >&2; }
fail() {
	log "$*"
	exit 1
}
have() { command -v "$1" >/dev/null 2>&1; }
# runuser keeps root's cwd, and node refuses to start where it can't read the nearest package.json.
as_runner() { (cd "$WORKSPACE_DIR" && runuser -u "$RUNNER" -- "$@"); }
npm_quiet() { npm --no-fund --no-audit --no-update-notifier --loglevel=error "$@"; }

# Some connections to a CDN crawl while others made at the same moment are fast. So a slow one is dropped, and a new one
# goes on from the same byte. The last try takes any speed, for a host whose own link is slow.
download() {
	local floor
	for floor in 300000 300000 300000 300000 300000 1; do
		curl -fsSL --proto =https --continue-at - --speed-limit "$floor" --speed-time 8 -o "$1" "$2" && return
	done
	return 1
}

check_sha256() {
	local got
	got=$(sha256sum "$1" | cut -d' ' -f1)
	[ "$got" = "$2" ] && return
	log "$1 has sha256 $got, want $2"
	return 1
}

unpack_grok() {
	local br=$1 want=$2 dest=$3
	mkdir -p "$(dirname "$dest")"
	node -e 'const fs = require("node:fs");
fs.writeFileSync(process.argv[2], require("node:zlib").brotliDecompressSync(fs.readFileSync(process.argv[1])), { mode: 0o755 });' "$br" "$dest.part"
	if ! check_sha256 "$dest.part" "$want"; then
		rm -f "$dest.part"
		fail "refusing $br"
	fi
	mv -f "$dest.part" "$dest"
}

unpack_cursor() {
	local tarball=$1 want=$2 dest=$3
	check_sha256 "$tarball" "$want" || fail "refusing $tarball"
	rm -rf "$dest"
	mkdir -p "$dest"
	tar -xzf "$tarball" -C "$dest" --strip-components=1 --no-same-owner
}

unpack_chrome() {
	local zip=$1 want=$2 dest=$3 staging
	check_sha256 "$zip" "$want" || fail "refusing $zip"
	staging=$(mktemp -d)
	unzip -q "$zip" -d "$staging"
	rm -rf "$dest"
	mkdir -p "$(dirname "$dest")"
	mv "$staging/chrome-headless-shell-linux64" "$dest"
	rm -rf "$staging"
}

# A fetch by commit is content-addressed, so the sha is the pin.
install_pstack() {
	local staging
	staging=$(mktemp -d)
	log "fetch $PSTACK_REPO at $PSTACK_SHA"
	git init -q "$staging"
	git -C "$staging" fetch -q --depth 1 "$PSTACK_REPO" "$PSTACK_SHA"
	git -C "$staging" checkout -q FETCH_HEAD
	rm -rf "$PSTACK_DIR"
	mkdir -p "$PSTACK_DIR/plugins"
	git -C "$staging" rev-parse HEAD >"$PSTACK_DIR/COMMIT"
	mv "$staging/plugins/pstack" "$PSTACK_PLUGIN"
	mv "$staging/VERSION" "$staging/LICENSE" "$staging/LICENSE-cursor-team-kit" "$staging/NOTICE-skills.md" "$PSTACK_DIR/"
	rm -rf "$staging"
}

in_virtual_machine() { ! systemd-detect-virt --quiet --container; }

install_docker() {
	local staging deb name want
	staging=$(mktemp -d)
	for deb in "${DOCKER_DEBS[@]}"; do
		name=${deb% *}
		log "download $name"
		download "$staging/$name.deb" "$DOCKER_URL/$name~debian.12~bookworm_amd64.deb" &
	done
	wait
	for deb in "${DOCKER_DEBS[@]}"; do
		read -r name want <<<"$deb"
		check_sha256 "$staging/$name.deb" "$want" || fail "refusing $name"
	done
	# The packages bring a daemon that runs as root, which nothing here may use.
	systemctl mask --quiet docker.service docker.socket containerd.service
	chmod 0755 "$staging"
	apt-get install -y -qq --no-install-recommends uidmap slirp4netns "$staging"/*.deb >&2
	rm -rf "$staging"
	write_docker_units
	systemctl daemon-reload
	systemctl enable --quiet --now "$DOCKER_UNIT.socket"
}

# The daemon runs as the agent's user and starts when something first opens /run/docker.sock, where every client looks. A
# container's processes run as other uids, so the unit's cgroup is what ends them. The agent has no systemd session, whose
# cgroup driver Docker would otherwise expect, so a container's own memory and CPU limits do nothing.
write_docker_units() {
	cat >"/etc/systemd/system/$DOCKER_UNIT.socket" <<UNIT
[Socket]
ListenStream=/run/docker.sock
SocketUser=$RUNNER
SocketMode=0600

[Install]
WantedBy=sockets.target
UNIT
	cat >"/etc/systemd/system/$DOCKER_UNIT.service" <<UNIT
[Unit]
Requires=$DOCKER_UNIT.socket
After=$DOCKER_UNIT.socket
StartLimitIntervalSec=0

[Service]
Type=notify
NotifyAccess=all
User=$RUNNER
RuntimeDirectory=$DOCKER_UNIT
Environment=XDG_RUNTIME_DIR=/run/$DOCKER_UNIT
# Older Testcontainers releases speak an API version that Docker 29 refuses by default.
Environment=DOCKER_MIN_API_VERSION=1.24
ExecStart=/usr/bin/dockerd-rootless.sh -H fd:// --exec-opt native.cgroupdriver=cgroupfs
TasksMax=$AGENT_TASKS
TimeoutStopSec=5
UNIT
}

runner_home() { getent passwd "$RUNNER" | cut -d: -f6; }

# Codex, Grok and Cursor all discover skills in ~/.agents/skills.
link_agent_skills() {
	local skills name
	skills=$(runner_home)/.agents/skills
	rm -rf "$(dirname "$skills")"
	mkdir -p "$skills"
	for name in "${PSTACK_SKILLS[@]}"; do ln -s "$PSTACK_PLUGIN/skills/$name" "$skills/$name"; done
	# The driver writes the factory skill at turn start, so the skill travels with the driver bundle, not the snapshot.
	ln -s "$FACTORY_PLUGIN/skills/factory" "$skills/factory"
	chown -hR root:root "$(dirname "$skills")"
	chmod 0755 "$(dirname "$skills")" "$skills"
}

# Holds the sha256 of the script that finished here, so an image that already ran this version is not provisioned twice.
INSTALLED=$FACTORY_DIR/installed
own_sha256() { sha256sum "${BASH_SOURCE[0]}" | cut -d' ' -f1; }
already_installed() { [ "$(cat "$INSTALLED" 2>/dev/null)" = "$(own_sha256)" ]; }

home_dirs() { printf '%s\n' /root "$(runner_home)"; }

install() {
	[ "$(id -u)" = 0 ] || fail "install must run as root"
	if already_installed; then
		log "this version is already installed"
		return
	fi
	rm -f "$INSTALLED"
	have node || fail "node is missing from the base image"
	local -a packages=(earlyoom "${BROWSER_PACKAGES[@]}")
	have git || packages+=(ca-certificates git)
	have curl || packages+=(ca-certificates curl)
	log "apt-get install ${packages[*]}"
	export DEBIAN_FRONTEND=noninteractive
	# The egress allow-list admits only HTTPS to deb.debian.org, which also serves debian-security.
	for src in /etc/apt/sources.list /etc/apt/sources.list.d/*; do
		if [ -f "$src" ]; then sed -i -E 's#https?://(deb|security)\.debian\.org/#https://deb.debian.org/#g' "$src"; fi
	done
	apt-get update -qq >&2
	apt-get install -y -qq --no-install-recommends "${packages[@]}" >&2
	id -u "$RUNNER" >/dev/null 2>&1 || useradd --create-home --user-group --shell /bin/bash "$RUNNER"
	if in_virtual_machine; then install_docker; fi
	apt-get clean
	rm -rf /var/lib/apt/lists/*
	echo "EARLYOOM_ARGS=\"$MEMORY_GUARD_ARGS\"" >/etc/default/earlyoom
	systemctl restart earlyoom

	mkdir -p "$FACTORY_DIR"
	write_manifest
	log "npm ci --ignore-scripts in $FACTORY_DIR"
	npm_quiet ci --prefix "$FACTORY_DIR" --ignore-scripts >&2
	rm -rf /root/.npm/_cacache
	# Bun's postinstall links its platform binary; it is the one install script that runs, pinned by the lockfile.
	(cd "$FACTORY_DIR/node_modules/bun" && node install.js) >&2
	for bin in bun bunx claude-agent-acp codex-acp codex; do ln -sfn "$FACTORY_DIR/node_modules/.bin/$bin" "/usr/local/bin/$bin"; done
	# What agent-browser's skipped postinstall does: the native binary sits in the package's bin/, beside its skills.
	ln -f "$FACTORY_DIR/node_modules/@agent-browser/cli-linux-x64-gnu/bin/agent-browser" "$FACTORY_DIR/node_modules/agent-browser/bin/agent-browser-linux-x64"
	chmod 0755 "$FACTORY_DIR/node_modules/agent-browser/bin/agent-browser-linux-x64"
	ln -sfn "$FACTORY_DIR/node_modules/agent-browser/bin/agent-browser-linux-x64" /usr/local/bin/agent-browser
	unpack_grok "$FACTORY_DIR/node_modules/@xai-official/grok-linux-x64/bin/grok.br" "$GROK_SHA256" "$FACTORY_DIR/grok/grok-$GROK_VERSION"
	ln -sfn "$FACTORY_DIR/grok/grok-$GROK_VERSION" /usr/local/bin/grok

	local tarball
	tarball=$(mktemp)
	log "download $CURSOR_AGENT_URL"
	download "$tarball" "$CURSOR_AGENT_URL"
	unpack_cursor "$tarball" "$CURSOR_AGENT_SHA256" "$CURSOR_AGENT_DIR"
	rm -f "$tarball"
	chown -R root:root "$CURSOR_AGENT_DIR"
	chmod -R a+rX,go-w "$(dirname "$CURSOR_AGENT_DIR")"
	ln -sfn "$CURSOR_AGENT_DIR/cursor-agent" /usr/local/bin/agent

	local zip
	zip=$(mktemp)
	log "download $CHROME_HEADLESS_SHELL_URL"
	download "$zip" "$CHROME_HEADLESS_SHELL_URL"
	unpack_chrome "$zip" "$CHROME_HEADLESS_SHELL_SHA256" "$CHROME_HEADLESS_SHELL_DIR"
	rm -f "$zip"
	chown -R root:root "$CHROME_HEADLESS_SHELL_DIR"
	chmod -R a+rX,go-w "$(dirname "$CHROME_HEADLESS_SHELL_DIR")"
	ln -sfn "$CHROME_HEADLESS_SHELL_DIR/chrome-headless-shell" "$CHROME_HEADLESS_SHELL"

	install_pstack

	link_agent_skills
	mkdir -p "$WORKSPACE_DIR"
	chown "$RUNNER:$RUNNER" "$WORKSPACE_DIR"
	chown -R root:root "$FACTORY_DIR"
	chmod -R a+rX,go-w "$FACTORY_DIR"
	# An image may ship files under /usr/local that the runner can write; root runs from there.
	chown -hR root:root /usr/local
	chmod -R go-w /usr/local

	local home state
	for home in $(home_dirs); do
		for state in "${AGENT_HOME_STATE[@]}"; do rm -rf "${home:?}/$state"; done
	done
	own_sha256 >"$INSTALLED"
}

runner_writable() { as_runner test -w "$1"; }

verify_containment() {
	local dir found
	local -a dirs
	IFS=: read -ra dirs <<<"$PATH"
	for dir in "${dirs[@]}" "$(npm prefix --global)" "$(npm root --global)"; do
		if [ -e "$dir" ] && runner_writable "$dir"; then fail "$dir, on root's PATH or npm's global prefix, is writable by $RUNNER"; fi
	done
	found=$(as_runner find "$FACTORY_DIR" "$(dirname "$CURSOR_AGENT_DIR")" "$(dirname "$CHROME_HEADLESS_SHELL_DIR")" /usr/local "$(runner_home)/.agents" -writable -print -quit 2>/dev/null) || true
	[ -z "$found" ] || fail "$found is writable by $RUNNER"
	if as_runner sudo -n true >/dev/null 2>&1; then fail "$RUNNER can sudo"; fi
	for group in $(id -nG "$RUNNER"); do
		case "$group" in root | sudo | wheel | adm | docker | disk) fail "$RUNNER is in group $group" ;; esac
	done
	log "setuid binaries: $(find / -xdev -perm -4000 -type f 2>/dev/null | sort | tr '\n' ' ')"
}

# The driver's prlimit wrapper: each target cut to root's hard limit, since runner can't raise one.
verify_limits() {
	local -a args=()
	local name target hard
	for name in nproc:$AGENT_TASKS fsize:$AGENT_FILE_BYTES nofile:$AGENT_OPEN_FILES; do
		target=${name#*:}
		name=${name%%:*}
		hard=$(prlimit --pid $$ --noheadings --raw --output HARD "--$name")
		if [ "$hard" != unlimited ] && [ "$hard" -lt "$target" ]; then
			log "the hard $name limit is $hard, below the turn's $target"
			target=$hard
		fi
		args+=("--$name=$target:$target")
	done
	as_runner prlimit "${args[@]}" -- true || fail "$RUNNER cannot run under the turn's limits: prlimit ${args[*]}"
}

verify_skills() {
	local version commit name
	local -a files=("$PSTACK_DIR/LICENSE" "$PSTACK_DIR/LICENSE-cursor-team-kit" "$PSTACK_DIR/NOTICE-skills.md" "$PSTACK_PLUGIN/.claude-plugin/plugin.json")
	version=$(cat "$PSTACK_DIR/VERSION") || fail "pstack is not installed in $PSTACK_DIR"
	[ "$version" = "$PSTACK_VERSION" ] || fail "pstack is $version, want $PSTACK_VERSION"
	commit=$(cat "$PSTACK_DIR/COMMIT")
	[ "$commit" = "$PSTACK_SHA" ] || fail "pstack is commit $commit, want $PSTACK_SHA"
	for name in "${PSTACK_SKILLS[@]}"; do files+=("$(runner_home)/.agents/skills/$name/SKILL.md"); done
	[ "$(readlink "$(runner_home)/.agents/skills/factory")" = "$FACTORY_PLUGIN/skills/factory" ] || fail "$(runner_home)/.agents/skills/factory does not link to $FACTORY_PLUGIN/skills/factory"
	as_runner cat "${files[@]}" >/dev/null || fail "$RUNNER cannot read every skill"
	printf '%s' "$version"
}

# Grok and Codex list ~/.agents/skills offline, so a harness bump that stops looking there fails the build, not a turn.
verify_discovery() {
	local probe_home=$1 listed
	as_runner ln -s "$(runner_home)/.agents" "$probe_home/.agents"
	as_runner mkdir -p "$probe_home/codex"
	listed=$(as_runner env HOME="$probe_home" TMPDIR="$probe_home" GROK_DISABLE_AUTOUPDATER=1 grok inspect --json |
		node -e 'console.log(JSON.parse(require("node:fs").readFileSync(0, "utf8")).skills.map((s) => s.name).join(" "))') || fail "$RUNNER cannot run grok inspect"
	[[ " $listed " == *" poteto-mode "* ]] || fail "grok lists skills [$listed], without poteto-mode"
	listed=$(as_runner env HOME="$probe_home" TMPDIR="$probe_home" CODEX_HOME="$probe_home/codex" codex debug prompt-input ok 2>/dev/null) || fail "$RUNNER cannot run codex debug prompt-input"
	[[ $listed == *"pstack:poteto-mode: "* ]] || fail "codex does not list pstack:poteto-mode"
}

package_version() { node -p "require(process.argv[1]).version" "$1/package.json" 2>/dev/null; }

verify_no_agent_state() {
	local home state
	for home in $(home_dirs); do
		for state in "${AGENT_HOME_STATE[@]}"; do
			[ ! -e "$home/$state" ] || fail "$home/$state would ship in the snapshot"
		done
	done
}

verify_memory_guard() {
	systemctl is-active --quiet earlyoom || fail "earlyoom is not running"
	[[ "$(pgrep -a earlyoom)" == *" $MEMORY_GUARD_ARGS" ]] || fail "earlyoom does not run with $MEMORY_GUARD_ARGS"
}

# Prints the version, and nothing in a container. It runs an image made here, since a verify may have no network.
verify_docker() {
	in_virtual_machine || return 0
	local version compose image=factory-verify
	version=$(as_runner docker version --format '{{.Server.Version}}') || fail "$RUNNER cannot reach Docker"
	[ "$version" = "$DOCKER_VERSION" ] || fail "docker is $version, want $DOCKER_VERSION"
	compose=$(as_runner docker compose version --short) || fail "$RUNNER cannot run docker compose"
	[ "$compose" = "$DOCKER_COMPOSE_VERSION" ] || fail "docker compose is $compose, want $DOCKER_COMPOSE_VERSION"
	tar -C /usr/libexec/docker -c docker-init | as_runner docker import - "$image" >/dev/null || fail "$RUNNER cannot make a Docker image"
	as_runner docker run --rm "$image" /docker-init --version >&2 || fail "$RUNNER cannot run a Docker container"
	# The daemon's state holds an id that every job would share.
	systemctl stop "$DOCKER_UNIT.socket" "$DOCKER_UNIT.service"
	rm -rf "$(runner_home)/.local/share/docker"
	systemctl start "$DOCKER_UNIT.socket"
	printf '%s' "$version"
}

verify() {
	local missing="" tool
	for tool in node npm git bun claude-agent-acp codex-acp codex agent grok chrome-headless-shell agent-browser runuser prlimit; do have "$tool" || missing="$missing $tool"; done
	[ -z "$missing" ] || fail "missing tools:$missing"

	local node_version bun_version git_version acp_version sdk_version codex_acp_version cursor_version grok_version chrome_version agent_browser_version pstack_version docker_version runner_uid probe_home
	node_version=$(node -p 'process.versions.node')
	[ "${node_version%%.*}" -ge "$NODE_MAJOR_MIN" ] || fail "node $node_version is older than $NODE_MAJOR_MIN"
	bun_version=$(bun --version)
	[ "$bun_version" = "$BUN_VERSION" ] || fail "bun is $bun_version, want $BUN_VERSION"
	git_version=$(git --version | cut -d' ' -f3)
	acp_version=$(package_version "$FACTORY_DIR/node_modules/@agentclientprotocol/claude-agent-acp") || fail "claude-agent-acp is not installed in $FACTORY_DIR"
	[ "$acp_version" = "$CLAUDE_AGENT_ACP_VERSION" ] || fail "claude-agent-acp is $acp_version, want $CLAUDE_AGENT_ACP_VERSION"
	sdk_version=$(package_version "$FACTORY_DIR/node_modules/@agentclientprotocol/sdk") || fail "@agentclientprotocol/sdk is not installed in $FACTORY_DIR"
	[ "$sdk_version" = "$ACP_SDK_VERSION" ] || fail "@agentclientprotocol/sdk is $sdk_version, want $ACP_SDK_VERSION"
	codex_acp_version=$(package_version "$FACTORY_DIR/node_modules/@agentclientprotocol/codex-acp") || fail "codex-acp is not installed in $FACTORY_DIR"
	[ "$codex_acp_version" = "$CODEX_ACP_VERSION" ] || fail "codex-acp is $codex_acp_version, want $CODEX_ACP_VERSION"
	chrome_version=$(chrome-headless-shell --version | awk '{ print $NF }') || fail "chrome-headless-shell does not run"
	[ "$chrome_version" = "$CHROME_HEADLESS_SHELL_VERSION" ] || fail "chrome-headless-shell is $chrome_version, want $CHROME_HEADLESS_SHELL_VERSION"

	runner_uid=$(id -u "$RUNNER" 2>/dev/null) || fail "user $RUNNER is missing"
	[ "$runner_uid" != 0 ] || fail "$RUNNER is root"
	[ -d "$WORKSPACE_DIR" ] || fail "$WORKSPACE_DIR is missing"
	as_runner test -w "$WORKSPACE_DIR" || fail "$WORKSPACE_DIR is not writable by $RUNNER"
	! as_runner test -w "$FACTORY_DIR" || fail "$FACTORY_DIR is writable by $RUNNER"
	as_runner bun --version >/dev/null || fail "$RUNNER cannot run bun"
	# The agents write per-user state on any run, so runner probes them from a home that is thrown away.
	probe_home=$(as_runner mktemp -d)
	as_runner env HOME="$probe_home" TMPDIR="$probe_home" CODEX_HOME="$probe_home/codex" codex --version >/dev/null || fail "$RUNNER cannot run codex"
	cursor_version=$(as_runner env HOME="$probe_home" TMPDIR="$probe_home" agent --version) || fail "$RUNNER cannot run agent"
	[ "$cursor_version" = "$CURSOR_AGENT_VERSION" ] || fail "agent is $cursor_version, want $CURSOR_AGENT_VERSION"
	grok_version=$(as_runner env HOME="$probe_home" TMPDIR="$probe_home" GROK_DISABLE_AUTOUPDATER=1 grok --version | cut -d' ' -f2) || fail "$RUNNER cannot run grok"
	[ "$grok_version" = "$GROK_VERSION" ] || fail "grok is $grok_version, want $GROK_VERSION"
	agent_browser_version=$(as_runner env HOME="$probe_home" TMPDIR="$probe_home" agent-browser --version | awk '{ print $NF }') || fail "$RUNNER cannot run agent-browser"
	[ "$agent_browser_version" = "$AGENT_BROWSER_VERSION" ] || fail "agent-browser is $agent_browser_version, want $AGENT_BROWSER_VERSION"
	as_runner env HOME="$probe_home" TMPDIR="$probe_home" AGENT_BROWSER_EXECUTABLE_PATH="$CHROME_HEADLESS_SHELL" AGENT_BROWSER_NO_VERSION_CHECK=1 AGENT_BROWSER_ARGS=--no-sandbox \
		agent-browser open 'data:text/html,<h1>ok</h1>' >&2 || fail "$RUNNER cannot open a page with agent-browser"
	as_runner env HOME="$probe_home" TMPDIR="$probe_home" agent-browser close >&2 || fail "agent-browser did not close the browser"
	pstack_version=$(verify_skills)
	docker_version=$(verify_docker)
	verify_discovery "$probe_home"
	rm -rf "$probe_home"
	as_runner node -e "require('$FACTORY_DIR/node_modules/@agentclientprotocol/sdk/package.json')" ||
		fail "$RUNNER cannot read @agentclientprotocol/sdk"
	verify_containment
	verify_memory_guard
	verify_limits
	verify_no_agent_state

	node -e 'const [node, bun, git, claudeAgentAcp, acpSdk, codexAcp, cursorAgent, grok, chromeHeadlessShell, agentBrowser, pstack, docker, runnerUid] = process.argv.slice(1);
console.log(JSON.stringify({ node, bun, git, claudeAgentAcp, acpSdk, codexAcp, cursorAgent, grok, chromeHeadlessShell, agentBrowser, pstack, docker: docker || null, runnerUid: Number(runnerUid) }));' \
		"$node_version" "$bun_version" "$git_version" "$acp_version" "$sdk_version" "$codex_acp_version" "$cursor_version" "$grok_version" "$chrome_version" "$agent_browser_version" "$pstack_version" "$docker_version" "$runner_uid"
}

write_manifest() {
	cat >"$FACTORY_DIR/package.json" <<JSON
{ "private": true, "type": "module", "dependencies": { "@agentclientprotocol/claude-agent-acp": "$CLAUDE_AGENT_ACP_VERSION", "@agentclientprotocol/codex-acp": "$CODEX_ACP_VERSION", "@agentclientprotocol/sdk": "$ACP_SDK_VERSION", "@xai-official/grok": "$GROK_VERSION", "@xai-official/grok-linux-x64": "$GROK_VERSION", "agent-browser": "$AGENT_BROWSER_VERSION", "bun": "$BUN_VERSION" } }
JSON
	cat >"$FACTORY_DIR/package-lock.json" <<'LOCK'
{
  "name": "lock2",
  "lockfileVersion": 3,
  "requires": true,
  "packages": {
    "": {
      "dependencies": {
        "@agentclientprotocol/claude-agent-acp": "0.119.2",
        "@agentclientprotocol/codex-acp": "2.12.1",
        "@agentclientprotocol/sdk": "2.15.0",
        "@xai-official/grok": "1.0.92",
        "@xai-official/grok-linux-x64": "1.0.92",
        "agent-browser": "0.45.1",
        "bun": "1.5.0"
      }
    },
    "node_modules/@agent-browser/cli-darwin-arm64": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-darwin-arm64/-/cli-darwin-arm64-0.45.1.tgz",
      "integrity": "sha512-aXZ6WQx0vTf+vnxytm1B7ycprkcJ82NA8PzCXj9XisvhTeD0OqlJGMeKxgXXtEdZWY1/CI0oEUbMotcX4p2mfg==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@agent-browser/cli-darwin-x64": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-darwin-x64/-/cli-darwin-x64-0.45.1.tgz",
      "integrity": "sha512-p8oXKsVm0upt1GrE0tWNouL4PtrBpW3GI0vfhzACjF8hDodB8kvEdDLj22OrolLUy+Gl0SskbbtAaKQ/hAWYJg==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@agent-browser/cli-linux-arm64-gnu": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-linux-arm64-gnu/-/cli-linux-arm64-gnu-0.45.1.tgz",
      "integrity": "sha512-9vX0bkQ/HbkJ5fkt/i2Yie2wM8uKZLE2jMn8PhhQwh/J8hTdSJu6yCmmmha2KJFHbefGtAfTu/AYk+8eN4T56A==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@agent-browser/cli-linux-arm64-musl": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-linux-arm64-musl/-/cli-linux-arm64-musl-0.45.1.tgz",
      "integrity": "sha512-5nwemF2F+afFQLzGoK4q+M0KeyU/tbgA9eTWkOizjWPVDj8V8WWLygJHGeBY8t6ewsn9xqnVIy3UoDdZnzaiaQ==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "musl"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@agent-browser/cli-linux-x64-gnu": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-linux-x64-gnu/-/cli-linux-x64-gnu-0.45.1.tgz",
      "integrity": "sha512-Qx8QtvN/t893L5IlOCPhM5N36k0687ER++Ha+z/80i7k9WiFbEwYM/uPbBuJIRntuoc6mHI5TSxeBNFm4RaQvA==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@agent-browser/cli-linux-x64-musl": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-linux-x64-musl/-/cli-linux-x64-musl-0.45.1.tgz",
      "integrity": "sha512-pNTzP0ISDf6u1jhoyqTM9ISfeFp/nE29fx3paYp52kugjG4TiB6dbPAkwX/Dk33rotxGBuUw4+4cp7p+hBDB3A==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "musl"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@agent-browser/cli-win32-x64-msvc": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/@agent-browser/cli-win32-x64-msvc/-/cli-win32-x64-msvc-0.45.1.tgz",
      "integrity": "sha512-9sarQzsBXqY5RqMi1ub+8IdPe6vHQMH9WaLEr3LQt2hnddsIV81EKLtXkhriAH9NbA36OWk4kb7VgTu9zs2Ydw==",
      "cpu": [
        "x64",
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@agentclientprotocol/claude-agent-acp": {
      "version": "0.119.2",
      "resolved": "https://registry.npmjs.org/@agentclientprotocol/claude-agent-acp/-/claude-agent-acp-0.119.2.tgz",
      "integrity": "sha512-q8WvXvC+k6AbGw42kZhDe05TSTZ6PlADdm2OAblvc8RBarMNDTuv3ck0i1QEEAqTHgMkKqExh2tk/KzudGTz9g==",
      "license": "Apache-2.0",
      "dependencies": {
        "@agentclientprotocol/sdk": "2.15.0",
        "@anthropic-ai/claude-agent-sdk": "0.3.355",
        "diff": "9.0.0",
        "zod": "4.6.7"
      },
      "bin": {
        "claude-agent-acp": "dist/index.js"
      },
      "engines": {
        "node": ">=22"
      }
    },
    "node_modules/@agentclientprotocol/codex-acp": {
      "version": "2.12.1",
      "resolved": "https://registry.npmjs.org/@agentclientprotocol/codex-acp/-/codex-acp-2.12.1.tgz",
      "integrity": "sha512-4RGVK+bI2T7kkcfzj4hkmCtX1bVmoXB1nR2IXmzX9KVCXUY6cj9clHkyuGQBuIs2swr9Tf0AdWcY+5fQaYHpZQ==",
      "license": "Apache-2.0",
      "dependencies": {
        "@agentclientprotocol/sdk": "~2.9.1",
        "@openai/codex": "^0.172.0",
        "cross-spawn": "^7.0.6",
        "diff": "^9.0.0",
        "open": "^11.0.1",
        "vscode-jsonrpc": "^9.0.1",
        "zod": "^4.0.0"
      },
      "bin": {
        "codex-acp": "dist/index.js"
      }
    },
    "node_modules/@agentclientprotocol/codex-acp/node_modules/@agentclientprotocol/sdk": {
      "version": "2.9.1",
      "resolved": "https://registry.npmjs.org/@agentclientprotocol/sdk/-/sdk-2.9.1.tgz",
      "integrity": "sha512-8iJdxGa3SunLfzqLLb3RfQFmr4hnmWeAyeAK6MbkJiXJbrRlMRgKsVnDl/7Hu48yu/30gAlytNDzh5W77rv5SA==",
      "license": "Apache-2.0",
      "peerDependencies": {
        "@modelcontextprotocol/server": "^2.4.0",
        "zod": "^3.25.76 || ^4.0.0"
      },
      "peerDependenciesMeta": {
        "@modelcontextprotocol/server": {
          "optional": true
        }
      }
    },
    "node_modules/@agentclientprotocol/sdk": {
      "version": "2.15.0",
      "resolved": "https://registry.npmjs.org/@agentclientprotocol/sdk/-/sdk-2.15.0.tgz",
      "integrity": "sha512-mB6TH8bRutv8sIO6/nfUzPbTGU+8wYgrK/YCl77CZppBw+LJngYIWVqho5W5ZdkUc7gApjw973HrRIAwfu6Cbg==",
      "license": "Apache-2.0",
      "peerDependencies": {
        "@modelcontextprotocol/server": "^2.4.0",
        "zod": "^3.25.76 || ^4.0.0"
      },
      "peerDependenciesMeta": {
        "@modelcontextprotocol/server": {
          "optional": true
        }
      }
    },
    "node_modules/@anthropic-ai/claude-agent-sdk": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/-/claude-agent-sdk-0.3.355.tgz",
      "integrity": "sha512-17eq37sz6AMnrKjmIcFA840LZX6lUFTYk2NGNtoKPH9zwTeKXs7GkROWNV7lpC8ipIfGERQ/ZhNA8YwKsyfyxQ==",
      "license": "SEE LICENSE IN README.md",
      "engines": {
        "node": ">=18.14.0"
      },
      "optionalDependencies": {
        "@anthropic-ai/claude-agent-sdk-darwin-arm64": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-darwin-x64": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-linux-arm64": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-linux-arm64-musl": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-linux-x64": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-linux-x64-musl": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-win32-arm64": "0.3.355",
        "@anthropic-ai/claude-agent-sdk-win32-x64": "0.3.355"
      },
      "peerDependencies": {
        "@anthropic-ai/sdk": ">=0.93.0",
        "@modelcontextprotocol/sdk": "^1.29.0",
        "zod": "^4.0.0"
      }
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-darwin-arm64/-/claude-agent-sdk-darwin-arm64-0.3.355.tgz",
      "integrity": "sha512-QSh2J//lY2glxWW7OZrlDVuOgD1uoZkofdz8qsmFEMGHgyuJzR/ulPp9qngD43EotkRbdiPqywRLHqZmBvtGjA==",
      "cpu": [
        "arm64"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-darwin-x64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-darwin-x64/-/claude-agent-sdk-darwin-x64-0.3.355.tgz",
      "integrity": "sha512-rqrXcJsK7VEICMDGyyafbJzHvpYgY/NQn6y1ZwOBLZiVZdZUyPHOMPCS/nTQCNrnLRvhukvHzfN5Fs09exhRrQ==",
      "cpu": [
        "x64"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-arm64/-/claude-agent-sdk-linux-arm64-0.3.355.tgz",
      "integrity": "sha512-jWqtzC2hGof1E0xSt5j8t0lpjmApx5vLRuRxDKcqvlb0cdoF8v25Zy6Cp4AAk8Y5USHQHj7VmbWOuso4vH6K/g==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-arm64-musl": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-arm64-musl/-/claude-agent-sdk-linux-arm64-musl-0.3.355.tgz",
      "integrity": "sha512-eyYDmNf7OwC69d5aTMfvfPcO1dMSsvUflNZxHKmbK6oTLFCPc4j6UUxmt9hCVHbiu6Qnie76FVr+I3G5FuQs/A==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "musl"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64/-/claude-agent-sdk-linux-x64-0.3.355.tgz",
      "integrity": "sha512-BAY9OFThLVV2U+m1PLFkYsOiifrV83pM5zBfANZ8GPKkTyyKGG0gOb1tJLhJvYdosL0AlkjwQ8zkmdLvk8YAEg==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-linux-x64-musl/-/claude-agent-sdk-linux-x64-musl-0.3.355.tgz",
      "integrity": "sha512-Gt0U5RE+ZZ2We3Iu8h2vUmU/vblFTwXMvJ5RqZ2zNS41HIb5ShAWli/85V0CIPV3nIz0QUQ+afbJNIPL2dCGnA==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "musl"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-win32-arm64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-win32-arm64/-/claude-agent-sdk-win32-arm64-0.3.355.tgz",
      "integrity": "sha512-EkXDRKLvsR9q+FtChqSSADFUsx9yjlWstl0Yq8e+7ZnzxemZ/GS+jjx1MG5rTHeyYAY4j/F61GTzoNYi4jNoiQ==",
      "cpu": [
        "arm64"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@anthropic-ai/claude-agent-sdk-win32-x64": {
      "version": "0.3.355",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk-win32-x64/-/claude-agent-sdk-win32-x64-0.3.355.tgz",
      "integrity": "sha512-RIW7S1ifY32aJZrgc3uDxj4PCCidfs7naI7x+EEMN/4FDnySTpqhi7UirKVYIc3ePND7o1oouZ1WwAAsynkR7w==",
      "cpu": [
        "x64"
      ],
      "license": "SEE LICENSE IN LICENSE.md",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@anthropic-ai/sdk": {
      "version": "1.25.0",
      "resolved": "https://registry.npmjs.org/@anthropic-ai/sdk/-/sdk-1.25.0.tgz",
      "integrity": "sha512-+PBRxK7amKUKyBpP32pyTOZlStogmvBf36RBeBK5osjWmpCupq9Z6FrdN+UiIR6+KdwbCR6196UWH9YOJAiuQQ==",
      "license": "Apache-2.0",
      "peer": true,
      "dependencies": {
        "@opentelemetry/api": "^1.4.1",
        "json-schema-to-ts": "^3.1.1",
        "standardwebhooks": ">=1.0.0 <1.4.0"
      },
      "bin": {
        "anthropic-ai-sdk": "bin/cli"
      },
      "peerDependencies": {
        "zod": "^3.25.0 || ^4.0.0"
      },
      "peerDependenciesMeta": {
        "zod": {
          "optional": true
        }
      }
    },
    "node_modules/@babel/runtime": {
      "version": "7.29.20",
      "resolved": "https://registry.npmjs.org/@babel/runtime/-/runtime-7.29.20.tgz",
      "integrity": "sha512-Q7uQeXR2XfuvErVZpkPQR71QDIuQ7jNCDgERD8JWLWyREcNj3MGHnt8DMstJPlCnwx5SwNcDsg7ZB/5GqcW+LQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=6.9.0"
      }
    },
    "node_modules/@hono/node-server": {
      "version": "2.2.0",
      "resolved": "https://registry.npmjs.org/@hono/node-server/-/node-server-2.2.0.tgz",
      "integrity": "sha512-eRiJ2DMgLE5RPSUmU/MApJpXf5TqK3RnGdqXldPExzX/90FdXN4o92r4TDSXowMSEJ6HSNJB6XfBiuiGsqdP4g==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=22.12.0"
      },
      "peerDependencies": {
        "hono": "^4 || ^5.0.0-0"
      }
    },
    "node_modules/@iarna/toml": {
      "version": "3.0.0",
      "resolved": "https://registry.npmjs.org/@iarna/toml/-/toml-3.0.0.tgz",
      "integrity": "sha512-td6ZUkz2oS3VeleBcN+m//Q6HlCFCPrnI0FZhrt/h4XqLEdOyYp2u21nd8MdsR+WJy5r9PTDaHTDDfhf4H4l6Q==",
      "license": "ISC"
    },
    "node_modules/@modelcontextprotocol/sdk": {
      "version": "1.32.3",
      "resolved": "https://registry.npmjs.org/@modelcontextprotocol/sdk/-/sdk-1.32.3.tgz",
      "integrity": "sha512-S6tReHTa9RR8WYYnofFPnLG4nqKWAQV6Oso4565HRMaPf0UwwMnfjM1SM+7wwVWhnleXTxuf0C1C6CAqUjE90w==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "@hono/node-server": "^1.19.9 || ^2.0.5",
        "ajv": "^8.17.1",
        "ajv-formats": "^3.0.1",
        "content-type": "^1.0.5",
        "cors": "^2.8.5",
        "cross-spawn": "^7.0.5",
        "eventsource": "^3.0.2",
        "eventsource-parser": "^3.0.0",
        "express": "^5.2.1",
        "express-rate-limit": "^8.2.1",
        "hono": "^4.11.4",
        "jose": "^6.1.3",
        "json-schema-typed": "^8.0.2",
        "pkce-challenge": "^5.0.0",
        "raw-body": "^3.0.0",
        "zod": "^3.25 || ^4.0",
        "zod-to-json-schema": "^3.25.1"
      },
      "engines": {
        "node": ">=18"
      },
      "peerDependencies": {
        "@cfworker/json-schema": "^4.1.1",
        "zod": "^3.25 || ^4.0"
      },
      "peerDependenciesMeta": {
        "@cfworker/json-schema": {
          "optional": true
        },
        "zod": {
          "optional": false
        }
      }
    },
    "node_modules/@openai/codex": {
      "version": "0.172.0",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0.tgz",
      "integrity": "sha512-yHf/6wbw4Zvha2M2ylDhDrU9FgfKLYgV6xSzSjlz3gxQNsiVLkXo+fPGwBqvP0A5geLtZs9wAbq+1v7+ZVWJ0g==",
      "license": "Apache-2.0",
      "bin": {
        "codex": "bin/codex.js"
      },
      "engines": {
        "node": ">=16"
      },
      "optionalDependencies": {
        "@openai/codex-darwin-arm64": "npm:@openai/codex@0.172.0-darwin-arm64",
        "@openai/codex-darwin-x64": "npm:@openai/codex@0.172.0-darwin-x64",
        "@openai/codex-linux-arm64": "npm:@openai/codex@0.172.0-linux-arm64",
        "@openai/codex-linux-x64": "npm:@openai/codex@0.172.0-linux-x64",
        "@openai/codex-win32-arm64": "npm:@openai/codex@0.172.0-win32-arm64",
        "@openai/codex-win32-x64": "npm:@openai/codex@0.172.0-win32-x64"
      }
    },
    "node_modules/@openai/codex-darwin-arm64": {
      "name": "@openai/codex",
      "version": "0.172.0-darwin-arm64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-arm64.tgz",
      "integrity": "sha512-B239wE7pGeOmjylfqLymDIwuL4QgQR7pQZc5phHpZ3t8UVkno9AS3dNPEprm7AzZHw3kf2I6Uf+uOFfjGegELQ==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@openai/codex-darwin-x64": {
      "name": "@openai/codex",
      "version": "0.172.0-darwin-x64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-darwin-x64.tgz",
      "integrity": "sha512-hrL9NQwH9E0WqK8Yofqe6fipE1XDSXx/C2fwSOagXdTRcjYXOrfQ9fSCKaKZXr/xm43ATdsRSjGGAn8IJhGmhA==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@openai/codex-linux-arm64": {
      "name": "@openai/codex",
      "version": "0.172.0-linux-arm64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-arm64.tgz",
      "integrity": "sha512-qLH5VdeTkPlknWgKkU11IlGMyyxKXp9vcj65libT3Zp4P3Kt7gEbK4YDXlDBqWtA09+fGnIUpWERs6BaNo86DA==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@openai/codex-linux-x64": {
      "name": "@openai/codex",
      "version": "0.172.0-linux-x64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-linux-x64.tgz",
      "integrity": "sha512-YJq6Wz3PFXV5LZ0OQc3/o+gpM3pLmQ/8n8uM2zF/m0O/8zED+uSPT8Ln1KGRrqR8Q6eon9YdWlhueAunVTZ+eg==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@openai/codex-win32-arm64": {
      "name": "@openai/codex",
      "version": "0.172.0-win32-arm64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-win32-arm64.tgz",
      "integrity": "sha512-lO+hS8rLV3xS5ZZZCBVfPTAqpI1VENId12qhzZ1jNPUBSzKQBOGKs+GHNplak1RHXXXpgK9UHkPQ3A2IvQ8lJg==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "win32"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@openai/codex-win32-x64": {
      "name": "@openai/codex",
      "version": "0.172.0-win32-x64",
      "resolved": "https://registry.npmjs.org/@openai/codex/-/codex-0.172.0-win32-x64.tgz",
      "integrity": "sha512-48pULjlTwpBZ/TfbOnpnmloHaTQAYELbaiKHEX7qmrtLFIcnPigaNN3omyetPdAuvrRXrmNFRlKfvQme19ZmRA==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "win32"
      ],
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/@opentelemetry/api": {
      "version": "1.10.0",
      "resolved": "https://registry.npmjs.org/@opentelemetry/api/-/api-1.10.0.tgz",
      "integrity": "sha512-lMkyes8iHrG+mk6WH7X70MdCLI2RS0FwNBY1PyQ8UemaijE2m5mv5A0Niy3HtbYTFrgkUEQjFMXmSAk2hQDuPQ==",
      "license": "Apache-2.0",
      "peer": true,
      "engines": {
        "node": ">=8.0.0"
      }
    },
    "node_modules/@oven/bun-darwin-aarch64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-darwin-aarch64/-/bun-darwin-aarch64-1.5.0.tgz",
      "integrity": "sha512-4TxAYZCfVYcbjWLSCJQHnSHy6MO+XcVeyntguKYiUZfuYsQAVb3M0urLb4e6GkUosL6r3hfbZUwvjKTiG3uNNQ==",
      "cpu": [
        "arm64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@oven/bun-darwin-x64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-darwin-x64/-/bun-darwin-x64-1.5.0.tgz",
      "integrity": "sha512-89GflEv5byPV6J6z+Zxu0l6HOxoNp69bY1gDezNp9Cxjb1Oy+ZHf8+9XrOfEdPxgAItKGsQBzaJTGtHdFYEJRg==",
      "cpu": [
        "x64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@oven/bun-freebsd-aarch64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-freebsd-aarch64/-/bun-freebsd-aarch64-1.5.0.tgz",
      "integrity": "sha512-ic5i+b1s1pyokBEPNf1YhywJVpRI+guyG1RB38dSNug7qYiOrkoBqu8BUPtKSy87kRr5r3/3450e5gStkO9+MQ==",
      "cpu": [
        "arm64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "freebsd"
      ]
    },
    "node_modules/@oven/bun-freebsd-x64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-freebsd-x64/-/bun-freebsd-x64-1.5.0.tgz",
      "integrity": "sha512-DsjsiTu4jz3x/34+p95PE/KvK9+QA92aCna0ojzSzhFAudkFT1gGkUyAiL/WuZqLwOnT/CEZq3YHd18w01g0Mw==",
      "cpu": [
        "x64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "freebsd"
      ]
    },
    "node_modules/@oven/bun-linux-aarch64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-aarch64/-/bun-linux-aarch64-1.5.0.tgz",
      "integrity": "sha512-2wuCl4uzDRyEcce91YcO/znzgCJPHNQ4tWp8tA24hreFW0jVlOwochNZ4ikPQ7rLFuh13ZpnWj766m3JcrVYhQ==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@oven/bun-linux-aarch64-android": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-aarch64-android/-/bun-linux-aarch64-android-1.5.0.tgz",
      "integrity": "sha512-tnhkoNPprz7dD40k/1fr9r1Q0M22TxVM6dAveeiGUjN+BSPCAWz3rIpgxjKTdR2LOWWOfo7lght/jlIsj8THYg==",
      "cpu": [
        "arm64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "android"
      ]
    },
    "node_modules/@oven/bun-linux-aarch64-musl": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-aarch64-musl/-/bun-linux-aarch64-musl-1.5.0.tgz",
      "integrity": "sha512-uHMFw7IYa4SdOzGx2VOspHzhfnokhjDzijTBIXmLDLMlhruztINa8fPrglLXcO+NW72EczF1u/Uh6mFKs+tizQ==",
      "cpu": [
        "arm64"
      ],
      "libc": [
        "musl"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@oven/bun-linux-x64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-x64/-/bun-linux-x64-1.5.0.tgz",
      "integrity": "sha512-D42dKQKqEJGGJ7ECSHkF8BV2M/nTP6ZJPr1p1ph3LHo79R4WPicLRDewd9O7yLRnExExNmr033YebWE8INHAPg==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "glibc"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@oven/bun-linux-x64-android": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-x64-android/-/bun-linux-x64-android-1.5.0.tgz",
      "integrity": "sha512-VY/6IIbeheSF+aGDB+8w/MOpnftmtOfKUKQUBmB87U6hK1YG5Cl9YGuAQIvEJlKy2i05rG8B8b3vDrfaf7Txiw==",
      "cpu": [
        "x64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "android"
      ]
    },
    "node_modules/@oven/bun-linux-x64-musl": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-linux-x64-musl/-/bun-linux-x64-musl-1.5.0.tgz",
      "integrity": "sha512-GMoAjsyAqgmE/8oOvyzs836TnfCbdzm3lH1ydY8W3SfttCw8WyfgrN/NSGep9umWH9wNYsjxHNv/IBXpDgTarA==",
      "cpu": [
        "x64"
      ],
      "libc": [
        "musl"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@oven/bun-windows-aarch64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-windows-aarch64/-/bun-windows-aarch64-1.5.0.tgz",
      "integrity": "sha512-ggpDqzEelHMQ3oEQXE+oRcOozstKZdDe9UJVZMsvCzZSIVQXSHAfv36xOZfIk9tj2y2nm0wBaiJfCQxgInEQeg==",
      "cpu": [
        "arm64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@oven/bun-windows-x64": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/@oven/bun-windows-x64/-/bun-windows-x64-1.5.0.tgz",
      "integrity": "sha512-9iCXtcNoh0fpbjttB6ee1m2nAJ2RNQSWbL4gW9DYW5NQfn61Twx/y3E3Ht5vlyD5eN3DKd5DaNJjkhy/IZ3+Fg==",
      "cpu": [
        "x64"
      ],
      "license": "MIT",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@stablelib/base64": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/@stablelib/base64/-/base64-1.0.1.tgz",
      "integrity": "sha512-1bnPQqSxSuc3Ii6MhBysoWCg58j97aUjuCSZrGSmDxNqtytIi0k8utUenAwTZN4V5mXXYGsVUI9zeBqy+jBOSQ==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/@xai-official/grok": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok/-/grok-1.0.92.tgz",
      "integrity": "sha512-tLFJjet/By28ylFusdhM+KXA5wlWxYBkhptW6sUbnuPicmROj23f57IIeWULK+VlKIA0pARkI4GKfdjwB1ol3w==",
      "cpu": [
        "arm64",
        "x64"
      ],
      "hasInstallScript": true,
      "license": "Apache-2.0",
      "os": [
        "darwin",
        "linux",
        "win32"
      ],
      "dependencies": {
        "@iarna/toml": "^3.0.0"
      },
      "bin": {
        "grok": "bin/grok"
      },
      "engines": {
        "node": ">=20"
      },
      "optionalDependencies": {
        "@xai-official/grok-darwin-arm64": "1.0.92",
        "@xai-official/grok-darwin-x64": "1.0.92",
        "@xai-official/grok-linux-arm64": "1.0.92",
        "@xai-official/grok-linux-x64": "1.0.92",
        "@xai-official/grok-win32-arm64": "1.0.92",
        "@xai-official/grok-win32-x64": "1.0.92"
      }
    },
    "node_modules/@xai-official/grok-darwin-arm64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-darwin-arm64/-/grok-darwin-arm64-1.0.92.tgz",
      "integrity": "sha512-sWqlpZz9xHMOfRa66iHBDkSG6BjRrEBSqALpVaCvuQZ/s3ZeME3+1YUXi1JLfq9DY5j0po6Yi34cf9791yqygg==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@xai-official/grok-darwin-x64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-darwin-x64/-/grok-darwin-x64-1.0.92.tgz",
      "integrity": "sha512-v6kY1zqEcIwI5my2IrrOi49eet2s0rVc7Wb2ygeBIUAUZAO45SZVFfRi8UD/wuk8YTF2EHcnczXp8KoEvmQH5Q==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "darwin"
      ]
    },
    "node_modules/@xai-official/grok-linux-arm64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-linux-arm64/-/grok-linux-arm64-1.0.92.tgz",
      "integrity": "sha512-46QIUxdE7OP98cVzxEcMOZ8+aFUudQaOi/Wt7btE83xjpnHt2NbOGCNRLteAn5cAvIOJ+xF2hBpYdw8kVzB+Ug==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "linux"
      ]
    },
    "node_modules/@xai-official/grok-linux-x64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-linux-x64/-/grok-linux-x64-1.0.92.tgz",
      "integrity": "sha512-qwls1sZya5yZorl7QcSvICMfANANRUSnCHMLJozAGZrmwwXeuBScJEHijNF5sjrDb3o+ivO0u65vtQNeLPesCA==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "os": [
        "linux"
      ]
    },
    "node_modules/@xai-official/grok-win32-arm64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-win32-arm64/-/grok-win32-arm64-1.0.92.tgz",
      "integrity": "sha512-B7VpUeXjYLqjooy30v5WuzFlqxvViSrsD70+u2P9atu0Fkys0cvcWzo8qt3UHTm9szMkAaFaC+Ir6rewI/Pukg==",
      "cpu": [
        "arm64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/@xai-official/grok-win32-x64": {
      "version": "1.0.92",
      "resolved": "https://registry.npmjs.org/@xai-official/grok-win32-x64/-/grok-win32-x64-1.0.92.tgz",
      "integrity": "sha512-BK+5YW14gMdiMYwJFhJgjgxmkp/R44KFJpzR021Vka1V8xiHx1OJekA+IOmY2GhDLaNg5mibpwmL0BClVILLpg==",
      "cpu": [
        "x64"
      ],
      "license": "Apache-2.0",
      "optional": true,
      "os": [
        "win32"
      ]
    },
    "node_modules/accepts": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/accepts/-/accepts-2.0.0.tgz",
      "integrity": "sha512-5cvg6CtKwfgdmVqY1WIiXKc3Q1bkRqGLi+2W/6ao+6Y7gu/RCwRuAhGEzh5B4KlszSuTLgZYuqFqo5bImjNKng==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "mime-types": "^3.0.0",
        "negotiator": "^1.0.0"
      },
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/agent-browser": {
      "version": "0.45.1",
      "resolved": "https://registry.npmjs.org/agent-browser/-/agent-browser-0.45.1.tgz",
      "integrity": "sha512-Uqhols+f/lDzeUCIfbqlAFuDg2i0BoPRLruFN+hoXJVsGENUVfB77Cgs0MI5WgtqIw3Jp+dWFqsgsI+MyaM/6Q==",
      "hasInstallScript": true,
      "license": "Apache-2.0",
      "bin": {
        "agent-browser": "bin/agent-browser.js"
      },
      "engines": {
        "node": ">=22.0.0"
      },
      "optionalDependencies": {
        "@agent-browser/cli-darwin-arm64": "0.45.1",
        "@agent-browser/cli-darwin-x64": "0.45.1",
        "@agent-browser/cli-linux-arm64-gnu": "0.45.1",
        "@agent-browser/cli-linux-arm64-musl": "0.45.1",
        "@agent-browser/cli-linux-x64-gnu": "0.45.1",
        "@agent-browser/cli-linux-x64-musl": "0.45.1",
        "@agent-browser/cli-win32-x64-msvc": "0.45.1"
      }
    },
    "node_modules/ajv": {
      "version": "8.20.0",
      "resolved": "https://registry.npmjs.org/ajv/-/ajv-8.20.0.tgz",
      "integrity": "sha512-Thbli+OlOj+iMPYFBVBfJ3OmCAnaSyNn4M1vz9T6Gka5Jt9ba/HIR56joy65tY6kx/FCF5VXNB819Y7/GUrBGA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "fast-deep-equal": "^3.1.3",
        "fast-uri": "^3.0.1",
        "json-schema-traverse": "^1.0.0",
        "require-from-string": "^2.0.2"
      },
      "funding": {
        "type": "github",
        "url": "https://github.com/sponsors/epoberezkin"
      }
    },
    "node_modules/ajv-formats": {
      "version": "3.0.1",
      "resolved": "https://registry.npmjs.org/ajv-formats/-/ajv-formats-3.0.1.tgz",
      "integrity": "sha512-8iUql50EUR+uUcdRQ3HDqa6EVyo3docL8g5WJ3FNcWmu62IbkGUue/pEyLBW8VGKKucTPgqeks4fIU1DA4yowQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "ajv": "^8.0.0"
      },
      "peerDependencies": {
        "ajv": "^8.0.0"
      },
      "peerDependenciesMeta": {
        "ajv": {
          "optional": true
        }
      }
    },
    "node_modules/body-parser": {
      "version": "2.4.0",
      "resolved": "https://registry.npmjs.org/body-parser/-/body-parser-2.4.0.tgz",
      "integrity": "sha512-Ifk1KcLrxaGt1occQagQNFNNOqRt1LFuehEnHHzB8Z6cRgIxRU1TBaiIsUiCdA+gy5PL7Y1IX31DNKkRmxtXjQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "bytes": "^3.1.2",
        "content-type": "^2.1.0",
        "debug": "^4.4.3",
        "http-errors": "^2.0.1",
        "iconv-lite": "^0.7.3",
        "on-finished": "^2.4.1",
        "qs": "^6.16.1",
        "raw-body": "^3.0.2",
        "type-is": "^2.1.0"
      },
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/body-parser/node_modules/content-type": {
      "version": "2.1.0",
      "resolved": "https://registry.npmjs.org/content-type/-/content-type-2.1.0.tgz",
      "integrity": "sha512-mj7UPXE0jaqaOsukNZRUEfEi2AcL7C/vwmwcHV0O97eO1E1pxBZuyjlZrx5seTaNBg1U6+o35wpa35Qfcc+7ag==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/bun": {
      "version": "1.5.0",
      "resolved": "https://registry.npmjs.org/bun/-/bun-1.5.0.tgz",
      "integrity": "sha512-fnjFwrqqG0tBFZJQAXa1ePCglq28xIWD/3dSw6yQgvmPhdlV5SCGUza6visx92X6PYy+4wiGOtRBlIwYjx3aGQ==",
      "cpu": [
        "arm64",
        "x64"
      ],
      "hasInstallScript": true,
      "license": "MIT",
      "os": [
        "darwin",
        "linux",
        "android",
        "freebsd",
        "win32"
      ],
      "bin": {
        "bun": "bin/bun.exe",
        "bunx": "bin/bunx.exe"
      },
      "optionalDependencies": {
        "@oven/bun-darwin-aarch64": "1.5.0",
        "@oven/bun-darwin-x64": "1.5.0",
        "@oven/bun-freebsd-aarch64": "1.5.0",
        "@oven/bun-freebsd-x64": "1.5.0",
        "@oven/bun-linux-aarch64": "1.5.0",
        "@oven/bun-linux-aarch64-android": "1.5.0",
        "@oven/bun-linux-aarch64-musl": "1.5.0",
        "@oven/bun-linux-x64": "1.5.0",
        "@oven/bun-linux-x64-android": "1.5.0",
        "@oven/bun-linux-x64-musl": "1.5.0",
        "@oven/bun-windows-aarch64": "1.5.0",
        "@oven/bun-windows-x64": "1.5.0"
      }
    },
    "node_modules/bundle-name": {
      "version": "4.1.1",
      "resolved": "https://registry.npmjs.org/bundle-name/-/bundle-name-4.1.1.tgz",
      "integrity": "sha512-DdH81/zPLVS11EUgWq3tEu/xn+EzljlMYooDNdzWEnFha3R3NBMpMV1UqYIpjYHV/SgpFKMIX1Oh7o06SjM/oA==",
      "license": "MIT",
      "dependencies": {
        "run-applescript": "^7.0.0"
      },
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/bytes": {
      "version": "3.1.2",
      "resolved": "https://registry.npmjs.org/bytes/-/bytes-3.1.2.tgz",
      "integrity": "sha512-/Nf7TyzTx6S3yRJObOAV7956r8cr2+Oj8AC5dt8wSP3BQAoeX58NoHyCU8P8zGkNXStjTSi6fzO6F0pBdcYbEg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/call-bind-apply-helpers": {
      "version": "1.0.2",
      "resolved": "https://registry.npmjs.org/call-bind-apply-helpers/-/call-bind-apply-helpers-1.0.2.tgz",
      "integrity": "sha512-Sp1ablJ0ivDkSzjcaJdxEunN5/XvksFJ2sMBFfq6x0ryhQV/2b/KwFe21cMpmHtPOSij8K99/wSfoEuTObmuMQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "es-errors": "^1.3.0",
        "function-bind": "^1.1.2"
      },
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/call-bound": {
      "version": "1.0.4",
      "resolved": "https://registry.npmjs.org/call-bound/-/call-bound-1.0.4.tgz",
      "integrity": "sha512-+ys997U96po4Kx/ABpBCqhA9EuxJaQWDQg7295H4hBphv3IZg0boBKuwYpt4YXp6MZ5AmZQnU/tyMTlRpaSejg==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "call-bind-apply-helpers": "^1.0.2",
        "get-intrinsic": "^1.3.0"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/content-disposition": {
      "version": "2.0.1",
      "resolved": "https://registry.npmjs.org/content-disposition/-/content-disposition-2.0.1.tgz",
      "integrity": "sha512-e+H0ZXHSWYrENhQzw1LPuP4oF5MzVKmDU6d3hxlvaPEYLLg62MxtQNPRx4SYSuYJSBUgnQIG4HIN2tEtNv7Dog==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/content-type": {
      "version": "1.0.5",
      "resolved": "https://registry.npmjs.org/content-type/-/content-type-1.0.5.tgz",
      "integrity": "sha512-nTjqfcBFEipKdXCv4YDQWCfmcLZKm81ldF0pAopTvyrFGVbcR6P/VAAd5G7N+0tTr8QqiU0tFadD6FK4NtJwOA==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/cookie": {
      "version": "0.7.2",
      "resolved": "https://registry.npmjs.org/cookie/-/cookie-0.7.2.tgz",
      "integrity": "sha512-yki5XnKuf750l50uGTllt6kKILY4nQ1eNIQatoXEByZ5dWgnKqbnqmTrBE5B4N7lrMJKQ2ytWMiTO2o0v6Ew/w==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/cookie-signature": {
      "version": "1.2.2",
      "resolved": "https://registry.npmjs.org/cookie-signature/-/cookie-signature-1.2.2.tgz",
      "integrity": "sha512-D76uU73ulSXrD1UXF4KE2TMxVVwhsnCgfAyTg9k8P6KGZjlXKrOLe4dJQKI3Bxi5wjesZoFXJWElNWBjPZMbhg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=6.6.0"
      }
    },
    "node_modules/cors": {
      "version": "2.8.6",
      "resolved": "https://registry.npmjs.org/cors/-/cors-2.8.6.tgz",
      "integrity": "sha512-tJtZBBHA6vjIAaF6EnIaq6laBBP9aq/Y3ouVJjEfoHbRBcHBAHYcMh/w8LDrk2PvIMMq8gmopa5D4V8RmbrxGw==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "object-assign": "^4",
        "vary": "^1"
      },
      "engines": {
        "node": ">= 0.10"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/cross-spawn": {
      "version": "7.0.6",
      "resolved": "https://registry.npmjs.org/cross-spawn/-/cross-spawn-7.0.6.tgz",
      "integrity": "sha512-uV2QOWP2nWzsy2aMp8aRibhi9dlzF5Hgh5SHaB9OiTGEyDTiJJyx0uy51QXdyWbtAHNua4XJzUKca3OzKUd3vA==",
      "license": "MIT",
      "dependencies": {
        "path-key": "^3.1.0",
        "shebang-command": "^2.0.0",
        "which": "^2.0.1"
      },
      "engines": {
        "node": ">= 8"
      }
    },
    "node_modules/debug": {
      "version": "4.4.3",
      "resolved": "https://registry.npmjs.org/debug/-/debug-4.4.3.tgz",
      "integrity": "sha512-RGwwWnwQvkVfavKVt22FGLw+xYSdzARwm0ru6DhTVA3umU5hZc28V3kO4stgYryrTlLpuvgI9GiijltAjNbcqA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "ms": "^2.1.3"
      },
      "engines": {
        "node": ">=6.0"
      },
      "peerDependenciesMeta": {
        "supports-color": {
          "optional": true
        }
      }
    },
    "node_modules/default-browser": {
      "version": "5.5.1",
      "resolved": "https://registry.npmjs.org/default-browser/-/default-browser-5.5.1.tgz",
      "integrity": "sha512-m1pAzaJgZ/gssEqlOhJkPJp8Xly7QyW6xcrkUa2KKcDeDSEMP7X8xipU3snUcfisTQx0w1AGae+9UtJSfVnXGw==",
      "license": "MIT",
      "dependencies": {
        "bundle-name": "^4.1.0",
        "default-browser-id": "^5.0.0"
      },
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/default-browser-id": {
      "version": "5.0.1",
      "resolved": "https://registry.npmjs.org/default-browser-id/-/default-browser-id-5.0.1.tgz",
      "integrity": "sha512-x1VCxdX4t+8wVfd1so/9w+vQ4vx7lKd2Qp5tDRutErwmR85OgmfX7RlLRMWafRMY7hbEiXIbudNrjOAPa/hL8Q==",
      "license": "MIT",
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/define-lazy-prop": {
      "version": "3.0.0",
      "resolved": "https://registry.npmjs.org/define-lazy-prop/-/define-lazy-prop-3.0.0.tgz",
      "integrity": "sha512-N+MeXYoqr3pOgn8xfyRPREN7gHakLYjhsHhWGT3fWAiL4IkAt0iDw14QiiEm2bE30c5XX5q0FtAA3CK5f9/BUg==",
      "license": "MIT",
      "engines": {
        "node": ">=12"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/depd": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/depd/-/depd-2.0.0.tgz",
      "integrity": "sha512-g7nH6P6dyDioJogAAGprGpCtVImJhpPk/roCzdb3fIh61/s/nPsfR6onyMwkCAR/OlC3yBC0lESvUoQEAssIrw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/diff": {
      "version": "9.0.0",
      "resolved": "https://registry.npmjs.org/diff/-/diff-9.0.0.tgz",
      "integrity": "sha512-svtcdpS8CgJyqAjEQIXdb3OjhFVVYjzGAPO8WGCmRbrml64SPw/jJD4GoE98aR7r25A0XcgrK3F02yw9R/vhQw==",
      "license": "BSD-3-Clause",
      "engines": {
        "node": ">=0.3.1"
      }
    },
    "node_modules/dunder-proto": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/dunder-proto/-/dunder-proto-1.0.1.tgz",
      "integrity": "sha512-KIN/nDJBQRcXw0MLVhZE9iQHmG68qAVIBg9CqmUYjmQIhgij9U5MFvrqkUL5FbtyyzZuOeOt0zdeRe4UY7ct+A==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "call-bind-apply-helpers": "^1.0.1",
        "es-errors": "^1.3.0",
        "gopd": "^1.2.0"
      },
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/ee-first": {
      "version": "1.1.1",
      "resolved": "https://registry.npmjs.org/ee-first/-/ee-first-1.1.1.tgz",
      "integrity": "sha512-WMwm9LhRUo+WUaRN+vRuETqG89IgZphVSNkdFgeb6sS/E4OrDIN7t48CAewSHXc6C8lefD8KKfr5vY61brQlow==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/encodeurl": {
      "version": "2.0.3",
      "resolved": "https://registry.npmjs.org/encodeurl/-/encodeurl-2.0.3.tgz",
      "integrity": "sha512-mIteYONiEfc4xWf2F1WXovh1c8npzS00vNeiUPdwFF+QlVJni+gNvpQltLMQhob8rew/bWWc/bGTuUr0EUGt0w==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/es-define-property": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/es-define-property/-/es-define-property-1.0.1.tgz",
      "integrity": "sha512-e3nRfgfUZ4rNGL232gUgX06QNyyez04KdjFrF+LTRoOXmrOgFKDg4BCdsjW8EnT69eqdYGmRpJwiPVYNrCaW3g==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/es-errors": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/es-errors/-/es-errors-1.3.0.tgz",
      "integrity": "sha512-Zf5H2Kxt2xjTvbJvP2ZWLEICxA6j+hAmMzIlypy4xcBg1vKVnx89Wy0GbS+kf5cwCVFFzdCFh2XSCFNULS6csw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/es-object-atoms": {
      "version": "1.1.2",
      "resolved": "https://registry.npmjs.org/es-object-atoms/-/es-object-atoms-1.1.2.tgz",
      "integrity": "sha512-HWcBoN6NileqtSydK2FqHbS/LoDd2pqrnQHLyJzBj4kOp/ky2MWMN694xOfkK8/SnUsW2DH7EfyVlydKCsm1Zw==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "es-errors": "^1.3.0"
      },
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/escape-html": {
      "version": "1.0.3",
      "resolved": "https://registry.npmjs.org/escape-html/-/escape-html-1.0.3.tgz",
      "integrity": "sha512-NiSupZ4OeuGwr68lGIeym/ksIZMJodUGOSCZ/FSnTxcrekbvqrgdUxlJOMpijaKZVjAJrWrGs/6Jy8OMuyj9ow==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/etag": {
      "version": "1.8.1",
      "resolved": "https://registry.npmjs.org/etag/-/etag-1.8.1.tgz",
      "integrity": "sha512-aIL5Fx7mawVa300al2BnEE4iNvo1qETxLrPI/o05L7z6go7fCw1J6EQmbK4FmJ2AS7kgVF/KEZWufBfdClMcPg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/eventsource": {
      "version": "3.0.7",
      "resolved": "https://registry.npmjs.org/eventsource/-/eventsource-3.0.7.tgz",
      "integrity": "sha512-CRT1WTyuQoD771GW56XEZFQ/ZoSfWid1alKGDYMmkt2yl8UXrVR4pspqWNEcqKvVIzg6PAltWjxcSSPrboA4iA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "eventsource-parser": "^3.0.1"
      },
      "engines": {
        "node": ">=18.0.0"
      }
    },
    "node_modules/eventsource-parser": {
      "version": "3.1.1",
      "resolved": "https://registry.npmjs.org/eventsource-parser/-/eventsource-parser-3.1.1.tgz",
      "integrity": "sha512-EKN1vKAMcZ8MlYMpaNuxN6R9yakzH6uajHcHVTqWJzvu5pWw9DyhbP35HH8MVBQ+dZjAfDxk+A8NiR9KWaXiyQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18.0.0"
      }
    },
    "node_modules/express": {
      "version": "5.3.0",
      "resolved": "https://registry.npmjs.org/express/-/express-5.3.0.tgz",
      "integrity": "sha512-qCqy1xSoaugxOD4IVHb1ZWdkvCF2W3aE2okKouWj8VwJ+ztskSiXoBnCSJqfKT+cVPJhuJqe9YLbY425+Zh00g==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "accepts": "^2.0.0",
        "body-parser": "^2.3.0",
        "content-disposition": "^2.0.1",
        "content-type": "^2.0.0",
        "cookie": "^0.7.1",
        "cookie-signature": "^1.2.1",
        "debug": "^4.4.0",
        "depd": "^2.0.0",
        "encodeurl": "^2.0.0",
        "escape-html": "^1.0.3",
        "etag": "^1.8.1",
        "finalhandler": "^2.1.0",
        "fresh": "^2.0.0",
        "http-errors": "^2.0.0",
        "merge-descriptors": "^2.0.0",
        "mime-types": "^3.0.0",
        "on-finished": "^2.4.1",
        "once": "^1.4.0",
        "parseurl": "^1.3.3",
        "proxy-addr": "^2.0.8",
        "qs": "^6.16.0",
        "range-parser": "^1.2.1",
        "router": "^2.2.0",
        "send": "^1.1.0",
        "serve-static": "^2.2.0",
        "statuses": "^2.0.1",
        "type-is": "^2.1.0",
        "vary": "^1.1.2"
      },
      "engines": {
        "node": ">= 18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/express-rate-limit": {
      "version": "8.7.6",
      "resolved": "https://registry.npmjs.org/express-rate-limit/-/express-rate-limit-8.7.6.tgz",
      "integrity": "sha512-dJhOEVq65pkGdDvM1sw/w8FbZTC+zvbfK53sW/7wXLnIaNw6p9lD9R5jz87T1XAyOKrxU8ICDlibW9VvlZ9p4Q==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "debug": "^4.4.3",
        "ip-address": "^10.2.0"
      },
      "engines": {
        "node": ">= 16"
      },
      "funding": {
        "url": "https://github.com/sponsors/express-rate-limit"
      },
      "peerDependencies": {
        "express": ">= 4.11"
      }
    },
    "node_modules/express/node_modules/content-type": {
      "version": "2.1.0",
      "resolved": "https://registry.npmjs.org/content-type/-/content-type-2.1.0.tgz",
      "integrity": "sha512-mj7UPXE0jaqaOsukNZRUEfEi2AcL7C/vwmwcHV0O97eO1E1pxBZuyjlZrx5seTaNBg1U6+o35wpa35Qfcc+7ag==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/fast-deep-equal": {
      "version": "3.1.3",
      "resolved": "https://registry.npmjs.org/fast-deep-equal/-/fast-deep-equal-3.1.3.tgz",
      "integrity": "sha512-f3qQ9oQy9j2AhBe/H9VC91wLmKBCCU/gDOnKNAYG5hswO7BLKj09Hc5HYNz9cGI++xlpDCIgDaitVs03ATR84Q==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/fast-sha256": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/fast-sha256/-/fast-sha256-1.3.0.tgz",
      "integrity": "sha512-n11RGP/lrWEFI/bWdygLxhI+pVeo1ZYIVwvvPkW7azl/rOy+F3HYRZ2K5zeE9mmkhQppyv9sQFx0JM9UabnpPQ==",
      "license": "Unlicense",
      "peer": true
    },
    "node_modules/fast-uri": {
      "version": "3.1.9",
      "resolved": "https://registry.npmjs.org/fast-uri/-/fast-uri-3.1.9.tgz",
      "integrity": "sha512-hS/0Wt3Ya043oKXs0sIxrMpKQITXhMLIrVAKKXi4gozGC9v7YRWVnXIZzjNPTO02M9BdxLCWqK1yRXgNziVyJQ==",
      "funding": [
        {
          "type": "github",
          "url": "https://github.com/sponsors/fastify"
        },
        {
          "type": "opencollective",
          "url": "https://opencollective.com/fastify"
        }
      ],
      "license": "BSD-3-Clause",
      "peer": true
    },
    "node_modules/finalhandler": {
      "version": "2.1.1",
      "resolved": "https://registry.npmjs.org/finalhandler/-/finalhandler-2.1.1.tgz",
      "integrity": "sha512-S8KoZgRZN+a5rNwqTxlZZePjT/4cnm0ROV70LedRHZ0p8u9fRID0hJUZQpkKLzro8LfmC8sx23bY6tVNxv8pQA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "debug": "^4.4.0",
        "encodeurl": "^2.0.0",
        "escape-html": "^1.0.3",
        "on-finished": "^2.4.1",
        "parseurl": "^1.3.3",
        "statuses": "^2.0.1"
      },
      "engines": {
        "node": ">= 18.0.0"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/forwarded": {
      "version": "0.2.0",
      "resolved": "https://registry.npmjs.org/forwarded/-/forwarded-0.2.0.tgz",
      "integrity": "sha512-buRG0fpBtRHSTCOASe6hD258tEubFoRLb4ZNA6NxMVHNw2gOcwHo9wyablzMzOA5z9xA9L1KNjk/Nt6MT9aYow==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/fresh": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/fresh/-/fresh-2.0.0.tgz",
      "integrity": "sha512-Rx/WycZ60HOaqLKAi6cHRKKI7zxWbJ31MhntmtwMoaTeF7XFH9hhBp8vITaMidfljRQ6eYWCKkaTK+ykVJHP2A==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/function-bind": {
      "version": "1.1.2",
      "resolved": "https://registry.npmjs.org/function-bind/-/function-bind-1.1.2.tgz",
      "integrity": "sha512-7XHNxH7qX9xG5mIwxkhumTox/MIRNcOgDrxWsMt2pAr23WHp6MrRlN7FBSFpCpr+oVO0F744iUgR82nJMfG2SA==",
      "license": "MIT",
      "peer": true,
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/get-intrinsic": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/get-intrinsic/-/get-intrinsic-1.3.0.tgz",
      "integrity": "sha512-9fSjSaos/fRIVIp+xSJlE6lfwhES7LNtKaCBIamHsjr2na1BiABJPo0mOjjz8GJDURarmCPGqaiVg5mfjb98CQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "call-bind-apply-helpers": "^1.0.2",
        "es-define-property": "^1.0.1",
        "es-errors": "^1.3.0",
        "es-object-atoms": "^1.1.1",
        "function-bind": "^1.1.2",
        "get-proto": "^1.0.1",
        "gopd": "^1.2.0",
        "has-symbols": "^1.1.0",
        "hasown": "^2.0.2",
        "math-intrinsics": "^1.1.0"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/get-proto": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/get-proto/-/get-proto-1.0.1.tgz",
      "integrity": "sha512-sTSfBjoXBp89JvIKIefqw7U2CCebsc74kiY6awiGogKtoSGbgjYE/G/+l9sF3MWFPNc9IcoOC4ODfKHfxFmp0g==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "dunder-proto": "^1.0.1",
        "es-object-atoms": "^1.0.0"
      },
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/gopd": {
      "version": "1.2.0",
      "resolved": "https://registry.npmjs.org/gopd/-/gopd-1.2.0.tgz",
      "integrity": "sha512-ZUKRh6/kUFoAiTAtTYPZJ3hw9wNxx+BIBOijnlG9PnrJsCcSjs1wyyD6vJpaYtgnzDrKYRSqf3OO6Rfa93xsRg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/has-symbols": {
      "version": "1.1.0",
      "resolved": "https://registry.npmjs.org/has-symbols/-/has-symbols-1.1.0.tgz",
      "integrity": "sha512-1cDNdwJ2Jaohmb3sg4OmKaMBwuC48sYni5HUw2DvsC8LjGTLK9h+eb1X6RyuOHe4hT0ULCW68iomhjUoKUqlPQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/hasown": {
      "version": "2.0.4",
      "resolved": "https://registry.npmjs.org/hasown/-/hasown-2.0.4.tgz",
      "integrity": "sha512-T2UbfbBEF32wiepXIsMlTW9+dDYC6wMh/t/vYA4tuOMKqWz/n3vr1NFSxQiyP+zk2mXsoMA/i/7qV6LKut1t1A==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "function-bind": "^1.1.2"
      },
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/hono": {
      "version": "4.13.28",
      "resolved": "https://registry.npmjs.org/hono/-/hono-4.13.28.tgz",
      "integrity": "sha512-LasKPaq2ZPkVTAOZj374th7lD1UXJx3Pl6dBmGzMi1KAoLd9JIiRABP8mlA3oKKF5JQmVD3EtBMUjVY6CtCwtw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=16.9.0"
      }
    },
    "node_modules/http-errors": {
      "version": "2.0.1",
      "resolved": "https://registry.npmjs.org/http-errors/-/http-errors-2.0.1.tgz",
      "integrity": "sha512-4FbRdAX+bSdmo4AUFuS0WNiPz8NgFt+r8ThgNWmlrjQjt1Q7ZR9+zTlce2859x4KSXrwIsaeTqDoKQmtP8pLmQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "depd": "~2.0.0",
        "inherits": "~2.0.4",
        "setprototypeof": "~1.2.0",
        "statuses": "~2.0.2",
        "toidentifier": "~1.0.1"
      },
      "engines": {
        "node": ">= 0.8"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/iconv-lite": {
      "version": "0.7.3",
      "resolved": "https://registry.npmjs.org/iconv-lite/-/iconv-lite-0.7.3.tgz",
      "integrity": "sha512-IKXpvIzjnC9XTAUbVBcMfGS0EPaIXtW6v+zr+RRp+hqULEpo0owZax6wyRwPOJbWbzjYspQwusTsfVr0ifh4uQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "safer-buffer": ">= 2.1.2 < 3.0.0"
      },
      "engines": {
        "node": ">=0.10.0"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/inherits": {
      "version": "2.0.4",
      "resolved": "https://registry.npmjs.org/inherits/-/inherits-2.0.4.tgz",
      "integrity": "sha512-k/vGaX4/Yla3WzyMCvTQOXYeIHvqOKtnqBduzTHpzpQZzAskKMhZ2K+EnBiSM9zGSoIFeMpXKxa4dYeZIQqewQ==",
      "license": "ISC",
      "peer": true
    },
    "node_modules/ip-address": {
      "version": "10.7.8",
      "resolved": "https://registry.npmjs.org/ip-address/-/ip-address-10.7.8.tgz",
      "integrity": "sha512-+8FnKCMojco38ZaIPeXH3tuGvPugGeu9qn3047/yst8m7wfd4B9H4rXTi9rD3hRTIQqYEj8EAea0MpBHR0m6Lg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 12"
      }
    },
    "node_modules/ipaddr.js": {
      "version": "1.9.1",
      "resolved": "https://registry.npmjs.org/ipaddr.js/-/ipaddr.js-1.9.1.tgz",
      "integrity": "sha512-0KI/607xoxSToH7GjN1FfSbLoU0+btTicjsQSWQlh/hZykN8KpmMf7uYwPW3R+akZ6R/w18ZlXSHBYXiYUPO3g==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.10"
      }
    },
    "node_modules/is-docker": {
      "version": "3.0.0",
      "resolved": "https://registry.npmjs.org/is-docker/-/is-docker-3.0.0.tgz",
      "integrity": "sha512-eljcgEDlEns/7AXFosB5K/2nCM4P7FQPkGc/DWLy5rmFEWvZayGrik1d9/QIY5nJ4f9YsVvBkA6kJpHn9rISdQ==",
      "license": "MIT",
      "bin": {
        "is-docker": "cli.js"
      },
      "engines": {
        "node": "^12.20.0 || ^14.13.1 || >=16.0.0"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/is-in-ssh": {
      "version": "1.0.0",
      "resolved": "https://registry.npmjs.org/is-in-ssh/-/is-in-ssh-1.0.0.tgz",
      "integrity": "sha512-jYa6Q9rH90kR1vKB6NM7qqd1mge3Fx4Dhw5TVlK1MUBqhEOuCagrEHMevNuCcbECmXZ0ThXkRm+Ymr51HwEPAw==",
      "license": "MIT",
      "engines": {
        "node": ">=20"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/is-inside-container": {
      "version": "1.0.0",
      "resolved": "https://registry.npmjs.org/is-inside-container/-/is-inside-container-1.0.0.tgz",
      "integrity": "sha512-KIYLCCJghfHZxqjYBE7rEy0OBuTd5xCHS7tHVgvCLkx7StIoaxwNW3hCALgEUjFfeRk+MG/Qxmp/vtETEF3tRA==",
      "license": "MIT",
      "dependencies": {
        "is-docker": "^3.0.0"
      },
      "bin": {
        "is-inside-container": "cli.js"
      },
      "engines": {
        "node": ">=14.16"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/is-promise": {
      "version": "4.0.0",
      "resolved": "https://registry.npmjs.org/is-promise/-/is-promise-4.0.0.tgz",
      "integrity": "sha512-hvpoI6korhJMnej285dSg6nu1+e6uxs7zG3BYAm5byqDsgJNWwxzM6z6iZiAgQR4TJ30JmBTOwqZUw3WlyH3AQ==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/is-wsl": {
      "version": "3.1.1",
      "resolved": "https://registry.npmjs.org/is-wsl/-/is-wsl-3.1.1.tgz",
      "integrity": "sha512-e6rvdUCiQCAuumZslxRJWR/Doq4VpPR82kqclvcS0efgt430SlGIk05vdCN58+VrzgtIcfNODjozVielycD4Sw==",
      "license": "MIT",
      "dependencies": {
        "is-inside-container": "^1.0.0"
      },
      "engines": {
        "node": ">=16"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/isexe": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/isexe/-/isexe-2.0.0.tgz",
      "integrity": "sha512-RHxMLp9lnKHGHRng9QFhRCMbYAcVpn69smSGcq3f36xjgVVWThj4qqLbTLlq7Ssj8B+fIQ1EuCEGI2lKsyQeIw==",
      "license": "ISC"
    },
    "node_modules/jose": {
      "version": "6.3.1",
      "resolved": "https://registry.npmjs.org/jose/-/jose-6.3.1.tgz",
      "integrity": "sha512-mk93iX+xGxYGLrE4ClUZQ7ejfBIr6BO8ZZJ0/sFHlMAA1lJJRkVTN1eOOf+OWHvX6d0yEAixxyPOE7P6oZhOEg==",
      "license": "MIT",
      "peer": true,
      "funding": {
        "url": "https://github.com/sponsors/panva"
      }
    },
    "node_modules/json-schema-to-ts": {
      "version": "3.1.1",
      "resolved": "https://registry.npmjs.org/json-schema-to-ts/-/json-schema-to-ts-3.1.1.tgz",
      "integrity": "sha512-+DWg8jCJG2TEnpy7kOm/7/AxaYoaRbjVB4LFZLySZlWn8exGs3A4OLJR966cVvU26N7X9TWxl+Jsw7dzAqKT6g==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "@babel/runtime": "^7.18.3",
        "ts-algebra": "^2.0.0"
      },
      "engines": {
        "node": ">=16"
      }
    },
    "node_modules/json-schema-traverse": {
      "version": "1.0.0",
      "resolved": "https://registry.npmjs.org/json-schema-traverse/-/json-schema-traverse-1.0.0.tgz",
      "integrity": "sha512-NM8/P9n3XjXhIZn1lLhkFaACTOURQXjWhV4BA/RnOv8xvgqtqpAX9IO4mRQxSx1Rlo4tqzeqb0sOlruaOy3dug==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/json-schema-typed": {
      "version": "8.0.2",
      "resolved": "https://registry.npmjs.org/json-schema-typed/-/json-schema-typed-8.0.2.tgz",
      "integrity": "sha512-fQhoXdcvc3V28x7C7BMs4P5+kNlgUURe2jmUT1T//oBRMDrqy1QPelJimwZGo7Hg9VPV3EQV5Bnq4hbFy2vetA==",
      "license": "BSD-2-Clause",
      "peer": true
    },
    "node_modules/math-intrinsics": {
      "version": "1.1.0",
      "resolved": "https://registry.npmjs.org/math-intrinsics/-/math-intrinsics-1.1.0.tgz",
      "integrity": "sha512-/IXtbwEk5HTPyEwyKX6hGkYXxM9nbj64B+ilVJnC/R6B0pH5G4V3b0pVbL7DBj4tkhBAppbQUlf6F6Xl9LHu1g==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      }
    },
    "node_modules/media-typer": {
      "version": "1.1.1",
      "resolved": "https://registry.npmjs.org/media-typer/-/media-typer-1.1.1.tgz",
      "integrity": "sha512-yz3xRaG20c6/BOzvYoDaGtPmGscs7YivItZEEqe6GbwNfHuxu9YNmvnEkMzKldAGY4/80pRcQRZSEnhquk9XuQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/merge-descriptors": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/merge-descriptors/-/merge-descriptors-2.0.0.tgz",
      "integrity": "sha512-Snk314V5ayFLhp3fkUREub6WtjBfPdCPY1Ln8/8munuLuiYhsABgBVWsozAG+MWMbVEvcdcpbi9R7ww22l9Q3g==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/mime-db": {
      "version": "1.54.0",
      "resolved": "https://registry.npmjs.org/mime-db/-/mime-db-1.54.0.tgz",
      "integrity": "sha512-aU5EJuIN2WDemCcAp2vFBfp/m4EAhWJnUNSSw0ixs7/kXbd6Pg64EmwJkNdFhB8aWt1sH2CTXrLxo/iAGV3oPQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      }
    },
    "node_modules/mime-types": {
      "version": "3.0.2",
      "resolved": "https://registry.npmjs.org/mime-types/-/mime-types-3.0.2.tgz",
      "integrity": "sha512-Lbgzdk0h4juoQ9fCKXW4by0UJqj+nOOrI9MJ1sSj4nI8aI2eo1qmvQEie4VD1glsS250n15LsWsYtCugiStS5A==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "mime-db": "^1.54.0"
      },
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/ms": {
      "version": "2.1.3",
      "resolved": "https://registry.npmjs.org/ms/-/ms-2.1.3.tgz",
      "integrity": "sha512-6FlzubTLZG3J2a/NVCAleEhjzq5oxgHyaCU9yYXvcLsvoVaHJq/s5xXI6/XXP6tz7R9xAOtHnSO/tXtF3WRTlA==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/negotiator": {
      "version": "1.1.0",
      "resolved": "https://registry.npmjs.org/negotiator/-/negotiator-1.1.0.tgz",
      "integrity": "sha512-NMPBRMJgiQHjbd8phG3Vebdx4kZ1H121rbl5IkMqeOsahptB9BKo/d7oJ3zTXqTgagn2bWlNSXkh0QUGM31RYg==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "content-type": "^2.1.0"
      },
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/negotiator/node_modules/content-type": {
      "version": "2.1.0",
      "resolved": "https://registry.npmjs.org/content-type/-/content-type-2.1.0.tgz",
      "integrity": "sha512-mj7UPXE0jaqaOsukNZRUEfEi2AcL7C/vwmwcHV0O97eO1E1pxBZuyjlZrx5seTaNBg1U6+o35wpa35Qfcc+7ag==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/object-assign": {
      "version": "4.1.1",
      "resolved": "https://registry.npmjs.org/object-assign/-/object-assign-4.1.1.tgz",
      "integrity": "sha512-rJgTQnkUnH1sFw8yT6VSU3zD3sWmu6sZhIseY8VX+GRu3P6F7Fu+JNDoXfklElbLJSnc3FUQHVe4cU5hj+BcUg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=0.10.0"
      }
    },
    "node_modules/object-inspect": {
      "version": "1.14.0",
      "resolved": "https://registry.npmjs.org/object-inspect/-/object-inspect-1.14.0.tgz",
      "integrity": "sha512-IVgHNlp/jwQX271+Xzoq9LZNTWXxZK+cEOrGBOBxXNbn7fapnZ+Ts6TVMgNOuAezwG2wdtnMX97tTPK6VEnuOQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/on-finished": {
      "version": "2.4.2",
      "resolved": "https://registry.npmjs.org/on-finished/-/on-finished-2.4.2.tgz",
      "integrity": "sha512-ATWUv387i+nLD49EiDoOft5scf32Vsdz3ktrQJG9bi7jRFmaXTssvyvj1EmeKVVgvesbqUtvQQvaS2TpTukAZQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "ee-first": "1.1.1"
      },
      "engines": {
        "node": ">= 0.8"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/once": {
      "version": "1.4.0",
      "resolved": "https://registry.npmjs.org/once/-/once-1.4.0.tgz",
      "integrity": "sha512-lNaJgI+2Q5URQBkccEKHTQOPaXdUxnZZElQTZY0MFUAuaEqe1E+Nyvgdz/aIyNi6Z9MzO5dv1H8n58/GELp3+w==",
      "license": "ISC",
      "peer": true,
      "dependencies": {
        "wrappy": "1"
      }
    },
    "node_modules/open": {
      "version": "11.0.4",
      "resolved": "https://registry.npmjs.org/open/-/open-11.0.4.tgz",
      "integrity": "sha512-++Zlftm0kVLPmzC06t6epuWmcRMDbI4z5P3NNX979WA/k23+NtSOynEGzsVfZwguKw2mi5umVgnBlJQMwRz4Pg==",
      "license": "MIT",
      "dependencies": {
        "default-browser": "^5.5.1",
        "define-lazy-prop": "^3.0.0",
        "is-in-ssh": "^1.0.0",
        "is-inside-container": "^1.0.0",
        "powershell-utils": "^0.2.1",
        "wsl-utils": "^1.0.0"
      },
      "engines": {
        "node": ">=20"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/parseurl": {
      "version": "1.3.3",
      "resolved": "https://registry.npmjs.org/parseurl/-/parseurl-1.3.3.tgz",
      "integrity": "sha512-CiyeOxFT/JZyN5m0z9PfXw4SCBJ6Sygz1Dpl0wqjlhDEGGBP1GnsUVEL0p63hoG1fcj3fHynXi9NYO4nWOL+qQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/path-key": {
      "version": "3.1.1",
      "resolved": "https://registry.npmjs.org/path-key/-/path-key-3.1.1.tgz",
      "integrity": "sha512-ojmeN0qd+y0jszEtoY48r0Peq5dwMEkIlCOu6Q5f41lfkswXuKtYrhgoTpLnyIcHm24Uhqx+5Tqm2InSwLhE6Q==",
      "license": "MIT",
      "engines": {
        "node": ">=8"
      }
    },
    "node_modules/path-to-regexp": {
      "version": "8.4.2",
      "resolved": "https://registry.npmjs.org/path-to-regexp/-/path-to-regexp-8.4.2.tgz",
      "integrity": "sha512-qRcuIdP69NPm4qbACK+aDogI5CBDMi1jKe0ry5rSQJz8JVLsC7jV8XpiJjGRLLol3N+R5ihGYcrPLTno6pAdBA==",
      "license": "MIT",
      "peer": true,
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/pkce-challenge": {
      "version": "5.0.2",
      "resolved": "https://registry.npmjs.org/pkce-challenge/-/pkce-challenge-5.0.2.tgz",
      "integrity": "sha512-vCc54+qyIfKC5e2UN28AZKElwqjLINgiIV3RKI8pDu93TjaAJoB3QrgMzEBouy8yOKsXVXdAinO1QArJf9x5WA==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=16.20.0"
      }
    },
    "node_modules/powershell-utils": {
      "version": "0.2.1",
      "resolved": "https://registry.npmjs.org/powershell-utils/-/powershell-utils-0.2.1.tgz",
      "integrity": "sha512-C+y9x90UElAddDZmV4qOx9W53B61PO7cIqWz2dQsWlwswuq4mr8NEwytdGKboYbQlGZ3awrkTeNvcZiZNHnQ8A==",
      "license": "MIT",
      "engines": {
        "node": ">=20"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/proxy-addr": {
      "version": "2.0.8",
      "resolved": "https://registry.npmjs.org/proxy-addr/-/proxy-addr-2.0.8.tgz",
      "integrity": "sha512-5nnx0yGyVUcY6t9RnWcARWtwT9F1D8O9rt08htPvnd49W1IgZtmLkhu9WfMzQj1cFxjHIO6connUNVW5k7AVyQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "forwarded": "0.2.0",
        "ipaddr.js": "1.9.1"
      },
      "engines": {
        "node": ">= 0.10"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/qs": {
      "version": "6.17.2",
      "resolved": "https://registry.npmjs.org/qs/-/qs-6.17.2.tgz",
      "integrity": "sha512-bvpC1/FAyCs9N4zOou5SfKHfyzEnDadNuspMmBKFU7enxU6Mx2DMtDhXavBs2G3SC1SpyDhJkOk5InIIMMEksw==",
      "license": "BSD-3-Clause",
      "peer": true,
      "dependencies": {
        "es-define-property": "^1.0.1",
        "side-channel": "^1.1.1"
      },
      "engines": {
        "node": ">=0.6"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/range-parser": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/range-parser/-/range-parser-1.3.0.tgz",
      "integrity": "sha512-hek2mFQpPuI4E1BBKrSto+BU3e3x4xuarsbiwr3+lf7p44juvFMV0XFWQAP3xUyqXA4RrXLIoaSUGbSt056ZMw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.6"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/raw-body": {
      "version": "3.0.2",
      "resolved": "https://registry.npmjs.org/raw-body/-/raw-body-3.0.2.tgz",
      "integrity": "sha512-K5zQjDllxWkf7Z5xJdV0/B0WTNqx6vxG70zJE4N0kBs4LovmEYWJzQGxC9bS9RAKu3bgM40lrd5zoLJ12MQ5BA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "bytes": "~3.1.2",
        "http-errors": "~2.0.1",
        "iconv-lite": "~0.7.0",
        "unpipe": "~1.0.0"
      },
      "engines": {
        "node": ">= 0.10"
      }
    },
    "node_modules/require-from-string": {
      "version": "2.0.2",
      "resolved": "https://registry.npmjs.org/require-from-string/-/require-from-string-2.0.2.tgz",
      "integrity": "sha512-Xf0nWe6RseziFMu+Ap9biiUbmplq6S9/p+7w7YXP/JBHhrUDDUhwa+vANyubuqfZWTveU//DYVGsDG7RKL/vEw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=0.10.0"
      }
    },
    "node_modules/router": {
      "version": "2.3.0",
      "resolved": "https://registry.npmjs.org/router/-/router-2.3.0.tgz",
      "integrity": "sha512-bpowRfGjEPe8t9R6fJIzhwmyCGAXwKvxBUsgJm+bJukwdcWmUXbMo7p22w7aYmQBPQTUMNqMV39YX0kMou3z8w==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "debug": "^4.4.0",
        "depd": "^2.0.0",
        "is-promise": "^4.0.0",
        "parseurl": "^1.3.3",
        "path-to-regexp": "^8.0.0"
      },
      "engines": {
        "node": ">= 18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/run-applescript": {
      "version": "7.1.0",
      "resolved": "https://registry.npmjs.org/run-applescript/-/run-applescript-7.1.0.tgz",
      "integrity": "sha512-DPe5pVFaAsinSaV6QjQ6gdiedWDcRCbUuiQfQa2wmWV7+xC9bGulGI8+TdRmoFkAPaBXk8CrAbnlY2ISniJ47Q==",
      "license": "MIT",
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/safer-buffer": {
      "version": "2.1.2",
      "resolved": "https://registry.npmjs.org/safer-buffer/-/safer-buffer-2.1.2.tgz",
      "integrity": "sha512-YZo3K82SD7Riyi0E1EQPojLz7kpepnSQI9IyPbHHg1XXXevb5dJI7tpyN2ADxGcQbHG7vcyRHk0cbwqcQriUtg==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/send": {
      "version": "1.2.1",
      "resolved": "https://registry.npmjs.org/send/-/send-1.2.1.tgz",
      "integrity": "sha512-1gnZf7DFcoIcajTjTwjwuDjzuz4PPcY2StKPlsGAQ1+YH20IRVrBaXSWmdjowTJ6u8Rc01PoYOGHXfP1mYcZNQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "debug": "^4.4.3",
        "encodeurl": "^2.0.0",
        "escape-html": "^1.0.3",
        "etag": "^1.8.1",
        "fresh": "^2.0.0",
        "http-errors": "^2.0.1",
        "mime-types": "^3.0.2",
        "ms": "^2.1.3",
        "on-finished": "^2.4.1",
        "range-parser": "^1.2.1",
        "statuses": "^2.0.2"
      },
      "engines": {
        "node": ">= 18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/serve-static": {
      "version": "2.2.1",
      "resolved": "https://registry.npmjs.org/serve-static/-/serve-static-2.2.1.tgz",
      "integrity": "sha512-xRXBn0pPqQTVQiC8wyQrKs2MOlX24zQ0POGaj0kultvoOCstBQM5yvOhAVSUwOMjQtTvsPWoNCHfPGwaaQJhTw==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "encodeurl": "^2.0.0",
        "escape-html": "^1.0.3",
        "parseurl": "^1.3.3",
        "send": "^1.2.0"
      },
      "engines": {
        "node": ">= 18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/setprototypeof": {
      "version": "1.2.0",
      "resolved": "https://registry.npmjs.org/setprototypeof/-/setprototypeof-1.2.0.tgz",
      "integrity": "sha512-E5LDX7Wrp85Kil5bhZv46j8jOeboKq5JMmYM3gVGdGH8xFpPWXUMsNrlODCrkoxMEeNi/XZIwuRvY4XNwYMJpw==",
      "license": "ISC",
      "peer": true
    },
    "node_modules/shebang-command": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/shebang-command/-/shebang-command-2.0.0.tgz",
      "integrity": "sha512-kHxr2zZpYtdmrN1qDjrrX/Z1rR1kG8Dx+gkpK1G4eXmvXswmcE1hTWBWYUzlraYw1/yZp6YuDY77YtvbN0dmDA==",
      "license": "MIT",
      "dependencies": {
        "shebang-regex": "^3.0.0"
      },
      "engines": {
        "node": ">=8"
      }
    },
    "node_modules/shebang-regex": {
      "version": "3.0.0",
      "resolved": "https://registry.npmjs.org/shebang-regex/-/shebang-regex-3.0.0.tgz",
      "integrity": "sha512-7++dFhtcx3353uBaq8DDR4NuxBetBzC7ZQOhmTQInHEd6bSrXdiEyzCvG07Z44UYdLShWUyXt5M/yhz8ekcb1A==",
      "license": "MIT",
      "engines": {
        "node": ">=8"
      }
    },
    "node_modules/side-channel": {
      "version": "1.1.1",
      "resolved": "https://registry.npmjs.org/side-channel/-/side-channel-1.1.1.tgz",
      "integrity": "sha512-6x6dK6zJdpTzF4sQeNYxwtvBzf6Eg4GtlesS94HOvTudUeyK2WXAaIfmDgsyslYrRBeFIlsi54AYsFGUuhmvrQ==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "es-errors": "^1.3.0",
        "object-inspect": "^1.13.4",
        "side-channel-list": "^1.0.1",
        "side-channel-map": "^1.0.1",
        "side-channel-weakmap": "^1.0.2"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/side-channel-list": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/side-channel-list/-/side-channel-list-1.0.1.tgz",
      "integrity": "sha512-mjn/0bi/oUURjc5Xl7IaWi/OJJJumuoJFQJfDDyO46+hBWsfaVM65TBHq2eoZBhzl9EchxOijpkbRC8SVBQU0w==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "es-errors": "^1.3.0",
        "object-inspect": "^1.13.4"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/side-channel-map": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/side-channel-map/-/side-channel-map-1.0.1.tgz",
      "integrity": "sha512-VCjCNfgMsby3tTdo02nbjtM/ewra6jPHmpThenkTYh8pG9ucZ/1P8So4u4FGBek/BjpOVsDCMoLA/iuBKIFXRA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "call-bound": "^1.0.2",
        "es-errors": "^1.3.0",
        "get-intrinsic": "^1.2.5",
        "object-inspect": "^1.13.3"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/side-channel-weakmap": {
      "version": "1.0.2",
      "resolved": "https://registry.npmjs.org/side-channel-weakmap/-/side-channel-weakmap-1.0.2.tgz",
      "integrity": "sha512-WPS/HvHQTYnHisLo9McqBHOJk2FkHO/tlpvldyrnem4aeQp4hai3gythswg6p01oSoTl58rcpiFAjF2br2Ak2A==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "call-bound": "^1.0.2",
        "es-errors": "^1.3.0",
        "get-intrinsic": "^1.2.5",
        "object-inspect": "^1.13.3",
        "side-channel-map": "^1.0.1"
      },
      "engines": {
        "node": ">= 0.4"
      },
      "funding": {
        "url": "https://github.com/sponsors/ljharb"
      }
    },
    "node_modules/standardwebhooks": {
      "version": "1.3.0",
      "resolved": "https://registry.npmjs.org/standardwebhooks/-/standardwebhooks-1.3.0.tgz",
      "integrity": "sha512-5W9skHjqAm2dlA9wWvglTP+oX47JX4lFXVk1aJV7+TG1snvTR4QXaVgPscEzvOw9GRreeavMwbqEeL+MGhZHCg==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "@stablelib/base64": "^1.0.0",
        "fast-sha256": "^1.3.0"
      }
    },
    "node_modules/statuses": {
      "version": "2.0.2",
      "resolved": "https://registry.npmjs.org/statuses/-/statuses-2.0.2.tgz",
      "integrity": "sha512-DvEy55V3DB7uknRo+4iOGT5fP1slR8wQohVdknigZPMpMstaKJQWhwiYBACJE3Ul2pTnATihhBYnRhZQHGBiRw==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/toidentifier": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/toidentifier/-/toidentifier-1.0.1.tgz",
      "integrity": "sha512-o5sSPKEkg/DIQNmH43V0/uerLrpzVedkUh8tGNvaeXpfpuwjKenlSox/2O/BTlZUtEe+JG7s5YhEz608PlAHRA==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=0.6"
      }
    },
    "node_modules/ts-algebra": {
      "version": "2.0.0",
      "resolved": "https://registry.npmjs.org/ts-algebra/-/ts-algebra-2.0.0.tgz",
      "integrity": "sha512-FPAhNPFMrkwz76P7cdjdmiShwMynZYN6SgOujD1urY4oNm80Ou9oMdmbR45LotcKOXoy7wSmHkRFE6Mxbrhefw==",
      "license": "MIT",
      "peer": true
    },
    "node_modules/type-is": {
      "version": "2.1.0",
      "resolved": "https://registry.npmjs.org/type-is/-/type-is-2.1.0.tgz",
      "integrity": "sha512-faYHw0anBbc/kWF3zFTEnxSFOAGUX9GFbOBthvDdLsIlEoWOFOtS0zgCiQYwIskL9iGXZL3kAXD8OoZ4GmMATA==",
      "license": "MIT",
      "peer": true,
      "dependencies": {
        "content-type": "^2.0.0",
        "media-typer": "^1.1.0",
        "mime-types": "^3.0.0"
      },
      "engines": {
        "node": ">= 18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/type-is/node_modules/content-type": {
      "version": "2.1.0",
      "resolved": "https://registry.npmjs.org/content-type/-/content-type-2.1.0.tgz",
      "integrity": "sha512-mj7UPXE0jaqaOsukNZRUEfEi2AcL7C/vwmwcHV0O97eO1E1pxBZuyjlZrx5seTaNBg1U6+o35wpa35Qfcc+7ag==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">=18"
      },
      "funding": {
        "type": "opencollective",
        "url": "https://opencollective.com/express"
      }
    },
    "node_modules/unpipe": {
      "version": "1.0.0",
      "resolved": "https://registry.npmjs.org/unpipe/-/unpipe-1.0.0.tgz",
      "integrity": "sha512-pjy2bYhSsufwWlKwPc+l3cN7+wuJlK6uz0YdJEOlQDbl6jo/YlPi4mb8agUkVC8BF7V8NuzeyPNqRksA3hztKQ==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/vary": {
      "version": "1.1.2",
      "resolved": "https://registry.npmjs.org/vary/-/vary-1.1.2.tgz",
      "integrity": "sha512-BNGbWLfd0eUPabhkXUVm0j8uuvREyTh5ovRa/dyow/BqAbZJyC+5fU+IzQOzmAKzYqYRAISoRhdQr3eIZ/PXqg==",
      "license": "MIT",
      "peer": true,
      "engines": {
        "node": ">= 0.8"
      }
    },
    "node_modules/vscode-jsonrpc": {
      "version": "9.0.3",
      "resolved": "https://registry.npmjs.org/vscode-jsonrpc/-/vscode-jsonrpc-9.0.3.tgz",
      "integrity": "sha512-qETYf9PCl1lVfwR+oBmMfc4vP2nqLNA35ABxorw3j06+xlKRgDVxbLgKm4Y/xPL0YWdeDjLoI4ImICIT3nB0zQ==",
      "license": "MIT",
      "engines": {
        "node": ">=14.0.0"
      }
    },
    "node_modules/which": {
      "version": "2.0.2",
      "resolved": "https://registry.npmjs.org/which/-/which-2.0.2.tgz",
      "integrity": "sha512-BLI3Tl1TW3Pvl70l3yq3Y64i+awpwXqsGBYWkkqMtnbXgrMD+yj7rhW0kuEDxzJaYXGjEW5ogapKNMEKNMjibA==",
      "license": "ISC",
      "dependencies": {
        "isexe": "^2.0.0"
      },
      "bin": {
        "node-which": "bin/node-which"
      },
      "engines": {
        "node": ">= 8"
      }
    },
    "node_modules/wrappy": {
      "version": "1.0.2",
      "resolved": "https://registry.npmjs.org/wrappy/-/wrappy-1.0.2.tgz",
      "integrity": "sha512-l4Sp/DRseor9wL6EvV2+TuQn63dMkPjZ/sp9XkghTEbV9KlPS1xUsZ3u7/IQO4wxtcFB4bgpQPRcR3QCvezPcQ==",
      "license": "ISC",
      "peer": true
    },
    "node_modules/wsl-utils": {
      "version": "1.0.1",
      "resolved": "https://registry.npmjs.org/wsl-utils/-/wsl-utils-1.0.1.tgz",
      "integrity": "sha512-c16PKLIRxBYpR3jSWsdS7SFp0COm5SOQdiFjY818dYFHJbMGuLBszpF07LBWmOS1uzrHa9VGdynsEgoeKy0oOQ==",
      "license": "MIT",
      "dependencies": {
        "is-wsl": "^3.1.0",
        "powershell-utils": "^0.2.0"
      },
      "engines": {
        "node": ">=20"
      },
      "funding": {
        "url": "https://github.com/sponsors/sindresorhus"
      }
    },
    "node_modules/zod": {
      "version": "4.6.7",
      "resolved": "https://registry.npmjs.org/zod/-/zod-4.6.7.tgz",
      "integrity": "sha512-g8W2D2kU6a8untc053fX1uVBKzM7yqAxW/3zwk83+6RyF2+SKOuV+c0wBDhUwzV1PaGapmZH+rmcUzPf+3CGwg==",
      "license": "MIT",
      "funding": {
        "url": "https://github.com/sponsors/colinhacks"
      }
    },
    "node_modules/zod-to-json-schema": {
      "version": "3.25.2",
      "resolved": "https://registry.npmjs.org/zod-to-json-schema/-/zod-to-json-schema-3.25.2.tgz",
      "integrity": "sha512-O/PgfnpT1xKSDeQYSCfRI5Gy3hPf91mKVDuYLUHZJMiDFptvP41MSnWofm8dnCm0256ZNfZIM7DSzuSMAFnjHA==",
      "license": "ISC",
      "peer": true,
      "peerDependencies": {
        "zod": "^3.25.28 || ^4"
      }
    }
  }
}
LOCK
}

if [ "${BASH_SOURCE[0]}" = "$0" ]; then
	case "${1:-}" in
	install) install ;;
	verify) verify ;;
	*) fail "usage: base.sh install|verify" ;;
	esac
fi
