#!/usr/bin/env bash
# Run on a local Docker engine with cgroup v2 and unprivileged LXC support.
# Only pct's configuration lookup is simulated. Linux namespaces, liblxc,
# uid/gid mapping, process attachment, cgroups and the guest executable are real.
set -euo pipefail
runner_dir="$(cd "$(dirname "$0")/.." && pwd)"
fixture=$(docker run --rm -d --privileged --cgroupns=private node:24-bookworm sleep 600)
trap 'docker rm -f "$fixture" >/dev/null' EXIT
docker cp "$runner_dir/." "$fixture:/tmp/guest-exec"
docker exec -i "$fixture" sh -eu <<'SETUP'
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends lxc python3-lxc busybox-static >/dev/null
guest_dir=/var/lib/lxc/1541
rootfs=$guest_dir/rootfs
mkdir -p "$rootfs/bin" "$rootfs/etc" "$rootfs/dev" "$rootfs/proc" "$rootfs/sys" "$rootfs/tmp"
chmod 1777 "$rootfs/tmp"
cp /bin/busybox "$rootfs/bin/"
for cmd in sh sleep id; do ln -s busybox "$rootfs/bin/$cmd"; done
cp -L --parents /usr/local/bin/node "$rootfs"
# Copy both the ELF interpreter and Node's shared libraries, on amd64 or arm64.
ldd /usr/local/bin/node | awk '{for (i=1;i<=NF;i++) if ($i ~ /^\//) print $i}' |
    xargs cp -L --parents -t "$rootfs"
chown -hR 100000:100000 "$rootfs"
cat > "$guest_dir/config" <<'CONFIG'
lxc.uts.name = os541-lxc-guest
lxc.rootfs.path = dir:/var/lib/lxc/1541/rootfs
lxc.idmap = u 0 100000 65536
lxc.idmap = g 0 100000 65536
lxc.init.cmd = /bin/sleep 600
lxc.mount.auto = proc:mixed
lxc.autodev = 1
lxc.net.0.type = empty
lxc.apparmor.profile = unconfined
CONFIG
mkdir -p /run/lock/lxc
cat > /usr/sbin/pct <<'PCT'
#!/bin/sh
[ "$*" = 'config 1541 --current 1' ] || exit 1
cat <<'CONFIG'
hostname: os541-lxc-guest
tags: fixture
searchdomain: site1.test
net0: name=eth0,hwaddr=02:00:00:00:15:41
unprivileged: 1
CONFIG
PCT
chmod +x /usr/sbin/pct
lxc-start -n 1541 -d -o /tmp/lxc.log -l WARN || { cat /tmp/lxc.log >&2; exit 1; }
install -m 0755 /tmp/guest-exec/mieweb-guest-exec /usr/local/sbin/
SETUP
docker exec "$fixture" /usr/bin/python3 /tmp/guest-exec/tests/verify.py
