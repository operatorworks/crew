# 02 Resource graph, bootstrap and outputs

In proposed `main.go`, use a thin Pulumi Go entry function and a proposed `deploy(ctx, settings)` with generated DigitalOcean constructors. Use stable Pulumi logical names and explicit physical names where Terraform sets them. Carry dependencies with generated outputs. Convert the Droplet ID once through a checked asynchronous integer conversion for its three consumers. Preserve unknown preview IDs and reject malformed, nonpositive or inexact values before they reach dependent inputs. Keep any error attached to the output and preserve dependency metadata. Complete input validation and bootstrap rendering before resource registration.

| Terraform address in `../digitalocean/main.tf` | Proposed Pulumi equivalent and behavior |
| --- | --- |
| `digitalocean_ssh_key.operator` | SshKey `operator`, physical name `<name>-operator` and operator public key |
| `digitalocean_volume.data` | Volume `data`, name `<name>-data`, region, GiB, ext4, exact source description, Protect |
| `digitalocean_droplet.crew` | Droplet `crew`, explicit name, region, decimal image, size, IPv6, monitoring, graceful shutdown, SSH fingerprint, rendered user data, Protect |
| `digitalocean_volume_attachment.data` | VolumeAttachment `data` from volume ID and numeric Droplet ID. Sole attachment owner. Omit Droplet VolumeIds. |
| `digitalocean_reserved_ip.public` | ReservedIp `public` with region |
| `digitalocean_reserved_ip_assignment.crew` | ReservedIpAssignment `crew` from numeric Droplet ID and reserved IP address |
| `digitalocean_firewall.crew` | Firewall `crew`, physical name `<name>-ingress`, numeric Droplet ID. SSH TCP 22 only from operator CIDRs. HTTP and HTTPS TCP from both world CIDRs. TCP and UDP 1–65535 plus ICMP egress to both world CIDRs. Preserve absent ICMP port range. |
| `digitalocean_spaces_bucket.backups` | SpacesBucket `backups`, explicit name and region, private ACL, enabled versioning, forceDestroy false, Protect |
| `digitalocean_record.ipv4[0]` | DnsRecord `ipv4` only with DNS opt-in, A from reserved IP |
| `digitalocean_record.ipv6[0]` | DnsRecord `ipv6` only with DNS opt-in, AAAA from Droplet IPv6 |

Keep firewall order as TCP 22, 80 and 443 ingress followed by TCP, UDP and ICMP egress. Keep world addresses in IPv4-then-IPv6 order. Both records use the existing zone, TTL 300 and the relative hostname preserving nested labels, or `@` at the apex. Apply `pulumi.DeleteBeforeReplace(true)` on all managed resources to match Terraform default replacement order. This matters especially for the SSH key, VolumeAttachment and ReservedIpAssignment. Assert resolved registration options and verify protected replacement semantics in the pinned engine. Keep delete and replacement protection on Droplet, Volume and Spaces bucket even when settings change.

Use proposed `bootstrap.go` to read `../../deploy/vm/pins.json` relative to `ctx.RootDirectory()`, which the host sets to the project directory. Require a present, non-null `systemPackages` map of string pins, ignore sibling manifest keys and sort package names. Feed that root via `RunInfo.RootDirectory` in the Go fixture. Use typed YAML marshaling for semantic parity. Render `#cloud-config\n`, package_update, base packages and pinned package tuples, user `crew-admin` with group, shell, sudo, locked password and SSH authorized key, disabled password SSH, and `/etc/crew/bootstrap.json` as root:root with string permissions `"0644"` and with only hostname and the exact `/dev/disk/by-id/scsi-0DO_Volume_<name>-data` path. Bad or unreadable pins file fails before registration. Test from normal module working directory and a clean checkout. Check list-valued `users`, `groups`, `ssh_authorized_keys` and `write_files`, boolean update and SSH settings, and package strings followed by name/version pairs. Compare parsed YAML and nested JSON so formatting variations do not obscure bootstrap behavior.

Export exactly six public outputs using the existing names. `public_ipv4` is reserved IP address, `public_ipv6` is Droplet IPv6 address, `hostname` is config, `volume_id` is Volume ID, `backup_endpoint` is Spaces endpoint and `backup_bucket` is the provider-returned bucket name. Use distinct synthetic outputs to catch accidental substitution. Verify optional DNS has no effect on output shape.
