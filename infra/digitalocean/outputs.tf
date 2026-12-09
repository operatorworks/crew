output "public_ipv4" { value = digitalocean_reserved_ip.public.ip_address }
output "public_ipv6" { value = digitalocean_droplet.crew.ipv6_address }
output "hostname" { value = var.hostname }
output "volume_id" { value = digitalocean_volume.data.id }
output "backup_endpoint" { value = digitalocean_spaces_bucket.backups.endpoint }
output "backup_bucket" { value = digitalocean_spaces_bucket.backups.name }
