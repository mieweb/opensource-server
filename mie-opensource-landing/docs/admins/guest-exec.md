# One-shot guest commands

Container owners and Manager admins can use `mieweb exec` on running, unprivileged Proxmox LXC guests. Enable it separately on each node. The laptop or CI runner uses its Manager credential. Only Manager needs a key for the node. Guests can have SSH disabled and all guest ports unpublished.

## Enable a node

Use a dedicated management key for each Manager site and node. Treat it as a credential for the eligible guests in that site's internal DNS domain on the node. The forced command pins this domain independently of the submitted request. Sites sharing a physical node must use distinct internal domains for this check to separate their guests. Manager handles authorization for individual callers.

1. On the Proxmox node, run `images/proxmox-ve/guest-exec/install-node.sh` from the release checkout as root. The runner uses Python 3, liblxc and Linux cgroup v2. The installer uses the distribution's Python bindings when available and otherwise downloads them through APT. Run the installer again after upgrading the node's distribution or Python ABI.
2. On Manager, install the OpenSSH client (`/usr/bin/ssh`) and create a dedicated key and config directory for this site and node. These examples use site `1` and a Manager node named `pve01`.

   ```sh
   install -d -m 0700 /etc/mieweb/guest-exec/1/pve01
   cd /etc/mieweb/guest-exec/1/pve01
   ssh-keygen -t ed25519 -N '' -f identity
   ```

3. On the node, append the Manager public key to root's SSH authorized keys with the forced command and restrictions below. Substitute the actual site ID, site's internal domain, Manager management IP, and public key. Use the node's management network for this connection. The key can only invoke the runner for its configured site.

   ```text
   restrict,from="10.0.0.3",command="/usr/local/lib/mieweb-guest-exec/mieweb-guest-exec 1 site1.internal" ssh-ed25519 <Manager public key>
   ```

4. On Manager, put the node's verified SSH host public key in the directory's `known_hosts` using the alias `guest-exec-pve01` for the hostname. Copy the key from the node console or an existing trusted inventory. Put the following in `ssh_config` in that directory, substituting the node's management address.

   ```sshconfig
   Host runner
       HostName 10.0.0.2
       User root
       HostKeyAlias guest-exec-pve01
       IdentityFile /etc/mieweb/guest-exec/1/pve01/identity
       UserKnownHostsFile /etc/mieweb/guest-exec/1/pve01/known_hosts
       GlobalKnownHostsFile /dev/null
   ```

5. From a laptop with the exec-capable OS provider and CLI, sign in to this Manager. Supply the Manager database ID for the container.

   ```sh
   mieweb login
   mieweb exec --site 1 --container 42 -- id
   mieweb exec --site 1 --container 42 -- node --version
   ```

Manager uses the authorized container record to select the node and Proxmox VMID. The node checks the current guest's Proxmox search domain, hostname, net0 MAC address, owner tag, running state, and user namespace before execution. Manager's provisioning sets the owner tag. Read-only collaborators cannot execute. Docker and simulated nodes report that this operation is unavailable.

## Guest identity and installation

The default process runs as numeric guest UID and GID `1000`, in `/`, with a standard executable search path and closed stdin. Each item after `--` is one argument. Call a shell explicitly for shell scripts. Image-level privileges such as sudo still obey the guest's configuration.

To allow installation as guest root, a node administrator can create a root-owned grant at `/etc/mieweb/guest-exec-root/<site-id>/<manager-container-id>.json`. Use the recorded values, including the original case of the stored MAC address. For example:

```json
{"vmid":1541,"hostname":"my-node-guest","macAddress":"02:00:00:00:15:41","owner":"alice"}
```

Make the grant directory writable only by root. The grant applies to every authorized exec on that guest, including commands submitted by the owner. Remove the file to return future commands to UID 1000. Changing the owner or guest identity also invalidates the grant.

## Results and limits

Manager accepts at most 128 arguments and 16 KiB total UTF-8 bytes including argument terminators. It keeps the first 64 KiB of stdout and stderr separately and reports truncation on each stream. A nonzero process exit still produces an HTTP 200 result. The CLI propagates the process exit code.

The runner enforces a 30-second limit and stops processes in its command cgroup at completion or timeout. If the runner receives SIGHUP or SIGTERM during a command, it also cleans up the cgroup, including detached children. A caller that receives the interruption reply sees an unknown outcome. For a long-lived service use the guest's service manager. Processes started separately by that manager have their own lifetime. If Manager loses contact after dispatch, the CLI reports an unknown outcome. Check the guest's state before rerunning an installer. Routine Manager audit events record the caller, guest, timing and outcome. Command arguments, credentials and output are omitted.
