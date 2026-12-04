# Cloud-image administrative accounts

The cloud-image Automation tab has a Sudo access select with three options:

- Sudo without password (default): grants the named user passwordless sudo.
- No sudo access: creates an ordinary user without granting sudo privileges.
- Sudo with password: grants sudo access requiring the user's password. This option is disabled until a user password is entered. If the password is subsequently cleared, validation requires a password or another sudo access selection before creation.

None of these options requires a root password. The guest image must support cloud-init and contain Bash. Sudo must be installed to use either sudo-enabled option.

Groups accepts comma-separated supplementary group names, for example `sudo, operators`. Missing groups are created before the user, existing groups are reused, and the user is added to all requested groups. Duplicate names are collapsed. This setting is preserved through deferred installation. Group names must start with a lowercase letter or underscore and contain at most 32 lowercase letters, digits, underscores or hyphens.

No sudo access means this wizard adds no per-user sudo rule. It does not revoke privileges granted by the image's existing group policies. Explicit membership in Ubuntu's `sudo` group or a configured `wheel` group can therefore grant sudo independently.

An SSH public key is installed for the named user. A supplied user password enables console login and SSH password authentication. Leave the user password blank for key-only access. Leaving the root password blank preserves the official Ubuntu cloud image's locked root account and disables root SSH access through cloud-init.

Hostname defaults to the VM name. An explicit hostname can be entered when the VM name is not a valid hostname. Hostnames are single DNS labels of up to 63 characters.

Setup script accepts Bash code to run as root inside the guest once during cloud-init's first-boot final stage, after account creation. It is written root-owned with mode 0700 and run with Bash's exit-on-error option. Blank scripts produce no executable file or command. This is intentional guest code execution, not host shell interpolation. The script is retained with pending provisioning settings for Create and edit, and removed from that metadata after installation. Scripts and their output can remain in the guest's cloud-init files and logs.

The Details tab's CPUs control opens the same CPU dialog used for existing VMs. It configures active and maximum vCPUs, sockets, cores, threads, and host/custom CPU mode before creation. Apply retains the selection in the creation form; Cancel discards dialog edits. Capabilities are queried for the selected libvirt connection. CPU settings are applied when the VM is defined, so Create and edit preserves them in its domain XML.

Both Create and run and Create and edit preserve the same account, key, privilege and hostname choices. After Create and edit, use Cockpit's Install action to perform the pending provisioning. Starting the libvirt domain outside that installation flow does not generate its cloud-init seed.

Existing pending definitions without a sudo access setting do not acquire sudo privileges automatically. Existing installed guests are not changed.

## Implementation

The NoCloud seed explicitly contains both user-data and nonempty meta-data, with a unique instance ID and local hostname. Do not rely on virt-install to synthesize an empty metadata file: versions that omit it produce a seed rejected by cloud-init.

The provisioning script emits structured cloud-config using JSON, which is valid YAML, preventing usernames, key comments and other string values from becoming configuration syntax. User passwords arrive as crypt hashes and are supplied through `hashed_passwd` during account creation, together with `lock_passwd: false`. An optional root password uses `chpasswd.users` with explicit `type: hash`.

Deferred installation records SSH keys, sudo access, groups, hostname and setup script in Cockpit's libvirt metadata. Metadata is serialized with ElementTree rather than interpolated XML. Successful installation removes pending credentials and configuration from this metadata. Password hashes remain sensitive and are retained in pending metadata until installation, as in the existing password workflow. The private seed source files are closed and removed after virt-install exits, including error paths.

## Build

Use the project's pinned dependency tooling:

```sh
make package-lock.json
NODE_ENV=production make
python3 test/test_cloud_provisioning.py -v
npm run eslint -- --quiet
```

The runtime plugin is the contents of `dist/`; Node, npm and the source checkout are not needed on the virtualization host. Deploy the complete plugin, not a replacement Python module: its Python scripts are embedded in the JavaScript bundle.

## Native acceptance

Use disposable Ubuntu 26.04 guests and validate both creation paths. Confirm local console password login, SSH key login, `sudo -n id -u` returning 0 for administrators, denied sudo for ordinary users, locked root with no root password supplied, the selected hostname, and root-filesystem expansion on a 250 GiB disk. Confirm that omitted console passwords do not allow password login. Confirm pending SSH keys survive page reload before Install. Inspect cloud-init status and errors inside the guest.

## Upstream context

- https://github.com/cockpit-project/cockpit-machines/issues/1377
- https://github.com/cockpit-project/cockpit-machines/issues/2022

The patch completes a key-authenticated administrative-account workflow and repairs deferred-install key preservation. The explicit password configuration is not evidence that any particular reported login failure has been diagnosed; that requires the affected guest's logs.
