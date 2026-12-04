#!/bin/sh
# Run on the Proxmox node as root from the directory containing the runner.
set -eu
runner_dir=/usr/local/lib/mieweb-guest-exec
src=$(dirname "$0")
test -x /usr/sbin/pct
test -e /sys/fs/cgroup/cgroup.controllers
install -d -o root -g root -m 755 "$runner_dir"
if ! /usr/bin/python3 -I -c 'import lxc' 2>/dev/null; then
    # Debian's python3-lxc depends on Debian's liblxc package, which can
    # conflict with lxc-pve. Stage only the signed distribution's Python
    # bindings; the dynamic linker uses the node's existing liblxc.so.1.
    tmp=$(mktemp -d)
    trap 'rm -rf "$tmp"' EXIT
    (cd "$tmp" && apt-get download python3-lxc)
    dpkg-deb -x "$tmp"/python3-lxc_*.deb "$tmp/tree"
    bindings="$tmp/tree/usr/lib/python3/dist-packages"
    install -d -o root -g root -m 755 "$runner_dir/python"
    cp -R "$bindings/lxc" "$bindings"/_lxc*.so "$runner_dir/python/"
    /usr/bin/python3 -I -c 'import sys; sys.path.insert(0, sys.argv[1]); import lxc' "$runner_dir/python"
fi
install -o root -g root -m 755 "$src/mieweb-guest-exec" "$runner_dir/mieweb-guest-exec"
