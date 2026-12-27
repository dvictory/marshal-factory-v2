# Run the factory on an Ubuntu host

This guide installs the whole factory on one Ubuntu 24.04 machine: the dashboard, the task worker, Postgres 17, and an [Incus](https://linuxcontainers.org/incus/) container per job on ZFS. Nothing runs in a cloud. The only outside services are GitHub, the model providers, and Linear or Slack if you connect them.

| Unit | What it runs |
|---|---|
| `factory-web` | The dashboard and the model proxy, on port 3000. Applies database migrations before it starts. |
| `factory-worker` | Takes tasks from the queue in Postgres and runs each attempt in a process of its own. Once a minute it suspends idle sandboxes and deletes expired ones. |
| `factory-egress` | The only way out of a sandbox. Listens on ports 80 and 443 of the sandbox bridge and forwards the hosts each sandbox's policy allows. |
| `factory-reconcile.timer` | Runs one reconcile tick a minute. |
| `factory-tunnel` | Optional. Lets GitHub, Linear and Slack call the factory through Cloudflare. See [Webhooks](#webhooks). |

## What you need

- Ubuntu 24.04 on x86-64. The shipped sizes fit 64 GB of RAM: 12 sandboxes of 4 GiB take 48 GiB, and ZFS, Postgres and the factory share the rest. See [Size it](#size-it) for another machine.
- An empty disk or partition for sandboxes. Without one the pool is a file on the root disk, which works and is slower.
- Outbound HTTPS. Nothing on the internet has to reach the host.
- A GitHub account that can install apps on your repositories, and a credential for at least one agent.

## Install

### 1. Packages

```sh
sudo apt update
sudo apt install -y incus zfsutils-linux git curl unzip openssl postgresql-common
sudo /usr/share/postgresql-common/pgdg/apt.postgresql.org.sh -y   # Ubuntu 24.04 itself ships Postgres 16
sudo apt install -y postgresql-17
```

The dashboard also needs Node.js 24 as `/usr/bin/node` or `/usr/local/bin/node`. Install it from [NodeSource](https://github.com/nodesource/distributions) or [nodejs.org](https://nodejs.org/en/download).

Bun goes to `/usr/local/bin`, where the units look for it. Use the version that `packageManager` in `package.json` names:

```sh
curl -fsSL https://bun.sh/install | sudo env BUN_INSTALL=/usr/local bash -s bun-v1.5.0
```

### 2. The code and its settings

```sh
sudo git clone https://github.com/dvictory/marshal-factory-v2.git /opt/marshal-factory
cd /opt/marshal-factory
sudo bun install --frozen-lockfile
sudo bun run build:web
sudo deploy/install.sh
sudo chown -R factory:factory apps/web/.next
```

`deploy/install.sh` creates the `factory` user, writes `/etc/marshal-factory/*.env` with fresh secrets, and installs the systemd units. It starts nothing, and running it again never touches settings you already have.

### 3. Postgres

```sh
sudo cp deploy/postgres/factory.conf /etc/postgresql/17/main/conf.d/factory.conf
sudo systemctl restart postgresql@17-main
sudo -u postgres createuser factory
sudo -u postgres createdb --owner factory factory
```

The services connect over the unix socket as the `factory` user, so there is no database password. If another Postgres already holds port 5432, `pg_lsclusters` shows the port the new cluster took. Add `&port=<port>` to `DATABASE_URL` in `factory.env`.

### 4. Incus and ZFS

```sh
sudo deploy/incus/setup.sh check    # reads the host and lists what is missing
sudo FACTORY_ZFS_SOURCE=/dev/disk/by-id/<empty disk> deploy/incus/setup.sh apply
sudo packages/sandbox/provision/build-incus-image.sh
sudo deploy/incus/setup.sh check
```

`apply` creates only what is missing: the ZFS pool, a sandbox bridge with no route to the internet, the network ACL, a second bridge that only image builds use, a restricted Incus project, and a client certificate that can manage that project and nothing else. It refuses a disk that already holds data.

The image build downloads the agents and takes several minutes. Run it again after `packages/sandbox/provision/base.sh` changes; the factory otherwise provisions the difference itself, inside its first snapshot build.

Two things on the host can get in the way, and `check` warns about both:

- **ZFS cache.** ZFS may take half the memory for its cache. Limit it to 8 GiB so the sandboxes have theirs:

  ```sh
  echo "options zfs zfs_arc_max=8589934592" | sudo tee /etc/modprobe.d/zfs-factory.conf
  sudo update-initramfs -u
  echo 8589934592 | sudo tee /sys/module/zfs/parameters/zfs_arc_max
  ```

- **Docker on the same host.** Docker drops forwarded traffic it does not know, which cuts the image build bridge off the internet. Let that bridge through:

  ```sh
  sudo iptables -I DOCKER-USER -i factorybuild0 -j ACCEPT
  sudo iptables -I DOCKER-USER -o factorybuild0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
  ```

  A reboot forgets these rules. Only an image build needs them, so run them again before the next one. Sandboxes are not affected.

Last, prove that sandboxes work on this host. The check starts four, and tests commands, files, limits, isolation, egress, snapshots, suspend and the cap. It takes under a minute, needs the units from [step 6](#6-start-it) running, and removes what it made:

```sh
sudo systemd-run --uid=factory --pipe --wait --quiet --working-directory=/opt/marshal-factory \
  -p EnvironmentFile=/etc/marshal-factory/factory.env -p EnvironmentFile=/etc/marshal-factory/incus.env \
  /usr/local/bin/bun apps/workflows/scripts/sandbox-check.ts
```

### 5. Sign-in and the owner

Pick the URL people will open, such as `http://factory.lan:3000`. Create a GitHub OAuth app at [GitHub developer settings](https://github.com/settings/applications/new) with that URL as its Homepage URL and `<URL>/api/auth/callback/github` as its callback URL. GitHub only redirects the browser there, so a LAN address works.

Then fill in the empty values:

| File | Value |
|---|---|
| `/etc/marshal-factory/factory.env` | `FACTORY_PUBLIC_URL`: the URL above. |
| `/etc/marshal-factory/web.env` | `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`: from the OAuth app. |
| | `FACTORY_OWNER_GITHUB_LOGIN`: your GitHub login. Only this account can sign in as the owner. |
| | `ANTHROPIC_API_KEY`: optional. Leave it empty if you connect Claude on the dashboard or use another agent. With neither, Claude jobs fail at once as not connected. |

Passkeys work only over HTTPS or on `localhost`, because browsers require it. [Tailscale](https://tailscale.com/kb/1312/serve) gives a private host an HTTPS name: `sudo tailscale serve --bg --https=10443 http://127.0.0.1:3000`. For a public one, see [Webhooks](#webhooks).

### 6. Start it

```sh
sudo systemctl enable --now factory-web factory-worker factory-egress factory-reconcile.timer
systemctl status 'factory-*'
curl -s http://127.0.0.1:3000/api/health
```

Open the dashboard, sign in, and follow **Setup**. It walks you through backing up the encryption key, the GitHub App, a harness, the base snapshot and the first repository.

## Webhooks

The factory polls by default (`FACTORY_INGRESS=poll`). Every 5 minutes it reads labeled GitHub and Linear issues, and it reads each open pull request on its own schedule. No inbound port has to be open to the internet, and these work late or not at all:

- A new issue or a reply takes up to 5 minutes to arrive, and a review or merge on a pull request that waits for you up to an hour.
- A push to a repo's default branch does not refresh the repo's recipe and warm snapshot until someone presses **Refresh recipe**.
- Adding the label to a failed Linear issue again does not retry it.
- Slack's commands and buttons do nothing, because they are calls Slack makes.

Webhooks fix all four. Set them up before you create the GitHub App, because an App made while polling has no webhook.

### Through a tunnel, with a private dashboard

A [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) publishes only the four webhook routes. The host opens no port, and every other path gets a 404 at the tunnel. You need a domain on Cloudflare. Cloudflare decrypts the traffic, so it can read what GitHub, Linear and Slack send.

1. Install `cloudflared` and log in. The login opens a page where you pick the domain:

   ```sh
   curl -fsSLO https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-linux-amd64.deb
   sudo dpkg -i cloudflared-linux-amd64.deb
   cloudflared tunnel login
   ```

2. Create the tunnel and its DNS name. `create` prints the tunnel's id:

   ```sh
   sudo install -d -m 0700 /etc/marshal-factory/tunnel
   cloudflared tunnel create marshal-factory
   cloudflared tunnel route dns marshal-factory factory-hooks.example.com
   sudo install -m 0600 ~/.cloudflared/<tunnel id>.json /etc/marshal-factory/tunnel/credentials.json
   sudo install -m 0600 deploy/tunnel/config.yml.example /etc/marshal-factory/tunnel/config.yml
   ```

3. Put the tunnel's id and your hostname in `/etc/marshal-factory/tunnel/config.yml`, then start it:

   ```sh
   sudo install -m 0644 deploy/tunnel/factory-tunnel.service /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now factory-tunnel
   ```

4. In `factory.env`, set `FACTORY_WEBHOOK_URL=https://factory-hooks.example.com` and `FACTORY_INGRESS=webhook`. Leave `FACTORY_PUBLIC_URL` as the dashboard's private address. Then `sudo systemctl restart factory-web factory-worker`.
5. Check it from anywhere. An unsigned call to a webhook route is refused by the factory (401, or 503 while no GitHub App exists), and any other path is a 404:

   ```sh
   curl -s -o /dev/null -w '%{http_code}\n' -X POST https://factory-hooks.example.com/api/github/webhook
   curl -s -o /dev/null -w '%{http_code}\n' https://factory-hooks.example.com/
   ```

Then delete `~/.cloudflared`. The login file in it can change the domain's tunnels and DNS, and the running tunnel does not use it. If GitHub's deliveries get a 403, Cloudflare's **Bot Fight Mode** may be challenging them. No rule can exempt a path on the free plan, so turn it off for the domain.

### Through a reverse proxy, with a public dashboard

1. Copy [proxy/Caddyfile.example](proxy/Caddyfile.example), and set the name and the host's own address in it. The proxy must bind that address, not `0.0.0.0`, because `factory-egress` holds ports 80 and 443 of the sandbox bridge.
2. In `factory.env`, set `FACTORY_PUBLIC_URL` to the HTTPS URL and `FACTORY_INGRESS=webhook`. Leave `FACTORY_WEBHOOK_URL` empty. Update both URLs of the OAuth app.
3. `sudo systemctl restart factory-web factory-worker`.

### If GitHub, Linear or Slack is already connected

- **GitHub:** open **Setup › GitHub App** and follow its Webhook card. An App made while polling needs its webhook URL set and **Active** and the events ticked in the App's settings. Then press **Reset webhook**.
- **Linear:** on **Setup › Linear**, press **Check again**.
- **Slack:** paste the manifest from **Setup › Slack** into the Slack app's **App Manifest** page.

The poll keeps running beside webhooks and picks up any that were missed, because GitHub does not send a failed delivery again by itself.

## Size it

| Setting | Default | Where |
|---|---|---|
| `FACTORY_MAX_SANDBOXES` | 12 | `incus.env` |
| `FACTORY_SANDBOX_MEMORY`, `FACTORY_SANDBOX_CPUS`, `FACTORY_SANDBOX_DISK` | 4GiB, 2, 20GiB | `incus.env` |
| `FACTORY_MAX_WORKERS` | 12 | `worker.env` |
| Running jobs | 3 | **Settings** in the dashboard |

Keep `FACTORY_MAX_SANDBOXES` × `FACTORY_SANDBOX_MEMORY` at or below three quarters of the host's memory. vCPUs may add up to more than the host has.

The sandbox cap is a hard limit. At the cap, a sandbox that has been idle for 5 minutes is suspended to make room. When none is idle, the new one waits and is tried again. Task runs over `FACTORY_MAX_WORKERS` wait in Postgres, and a quarter of the slots are kept from long tasks, so agents at work never hold up merges or answers.

Give each more running job at least one worker slot, and raise `max_connections` in `deploy/postgres/factory.conf` by 5 for each worker you add past 30.

## Virtual machines instead of containers

A container shares the host's kernel. A KVM virtual machine has its own, which is a stronger boundary for code you do not trust. It is also the only kind of sandbox where agents can use Docker, so choose it if your test suites use Testcontainers or Compose. It costs more memory (about 680 MB idle, against 50 MB) and a slower start (about 9 seconds, against 1). On a host with `/dev/kvm`:

```sh
sudo apt install -y qemu-system-x86 qemu-system-modules-spice ovmf
sudo systemctl restart incus        # it looks for QEMU when it starts
sudo packages/sandbox/provision/build-incus-image.sh --vm
sudo sed -i 's/^FACTORY_INCUS_INSTANCE_TYPE=.*/FACTORY_INCUS_INSTANCE_TYPE=virtual-machine/' /etc/marshal-factory/incus.env
sudo sed -i 's/^FACTORY_SANDBOX_GROUP_ID=.*//' /etc/marshal-factory/incus.env
echo FACTORY_SANDBOX_GROUP_ID=sbg-factoryvm | sudo tee -a /etc/marshal-factory/incus.env
sudo systemctl restart factory-web factory-worker factory-egress
```

The new group id matters. A snapshot of a container cannot start a virtual machine, and snapshots are looked up by group, so the factory builds a new base snapshot for the new group.

Lower `FACTORY_MAX_SANDBOXES` too, because a virtual machine keeps most of the memory it has once used. Docker in a sandbox reaches Docker Hub. For any other registry, list its hosts under `hosts` in the repo's `.factory/setup.json`.

## Day to day

```sh
journalctl -u factory-worker -f                  # every task attempt, as JSON lines
systemctl list-timers factory-reconcile.timer
sudo incus list --project factory                # the sandboxes, sbx-…
```

**Start a task by hand.** The operator tasks in `apps/workflows/src/index.ts` run through the same queue:

```sh
sudo systemd-run --uid=factory --pipe --wait --quiet --working-directory=/opt/marshal-factory \
  -p EnvironmentFile=/etc/marshal-factory/factory.env \
  /usr/local/bin/bun apps/workflows/src/start.ts buildBaseSnapshot
```

**Update.**

```sh
cd /opt/marshal-factory
sudo git pull --ff-only
sudo bun install --frozen-lockfile
sudo bun run build:web
sudo chown -R factory:factory apps/web/.next
sudo deploy/install.sh
sudo systemctl restart factory-web factory-worker factory-egress
```

`factory-web` migrates the database first, and the worker waits for the schema its code expects. A stopping worker gives its attempts 10 seconds and puts the rest back in the queue. An agent keeps working inside its sandbox meanwhile, and the next attempt reads on from the last event in Postgres.

**Back up.** Two things cannot be made again: the database, and `FACTORY_ENCRYPTION_KEY` in `/etc/marshal-factory/factory.env`. Without the key, no saved credential can be opened. Keep it somewhere other than the database dump.

```sh
sudo -u postgres pg_dump -Fc factory > factory.dump
```

Sandboxes and snapshots need no backup. The factory builds new ones.

**Suspended sandboxes.** A sandbox unused for 15 minutes is stopped. Its disk stays and it uses no memory. The next command starts it again. Processes do not survive this, so a server an agent left running in the background is gone.

## When something is wrong

| What you see | Look at |
|---|---|
| **Health** says the reconcile task is late | `systemctl status factory-reconcile.timer factory-worker` |
| Sandboxes read "the sandbox host did not answer" | `systemctl status incus`, then `deploy/incus/setup.sh check` |
| The base snapshot fails to build | The error under **Snapshots** on **Health**. A download that failed is usually a host missing from the builder's allow-list or an egress gateway that is down. |
| A command in a sandbox cannot reach a host | `journalctl -u factory-egress`. Each refusal names the host. A name on your LAN also needs `FACTORY_EGRESS_PRIVATE_HOSTS`. |
| An agent's sign-in fails with "failed to lookup address information" | `sudo deploy/incus/setup.sh check`. If it names `raw.dnsmasq`, the bridge is older than this setting. Set it with `sudo incus network set factorybr0 --project default raw.dnsmasq="$(printf 'no-resolv\naddress=/#/10.77.0.1\nlocal=/#/')"`. |
| Every task waits | `sudo -u postgres psql factory -c "select task, state, attempts, error from task_runs order by created_at desc limit 20"` |
