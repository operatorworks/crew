locals {
  volume_name     = "${var.name}-data"
  dns_name        = var.dns_zone == null ? null : var.hostname == var.dns_zone ? "@" : trimsuffix(var.hostname, ".${var.dns_zone}")
  system_packages = jsondecode(file("${path.module}/../../deploy/vm/pins.json")).systemPackages
  bootstrap = {
    package_update = true
    packages       = concat(["ca-certificates", "curl", "gnupg", "unzip", "jq"], [for name, version in local.system_packages : [name, version]])
    users = [{
      name                = "crew-admin"
      groups              = ["sudo"]
      shell               = "/bin/bash"
      sudo                = "ALL=(ALL) NOPASSWD:ALL"
      lock_passwd         = true
      ssh_authorized_keys = [var.ssh_public_key]
    }]
    ssh_pwauth = false
    write_files = [{
      path        = "/etc/crew/bootstrap.json"
      owner       = "root:root"
      permissions = "0644"
      content = jsonencode({
        hostname      = var.hostname
        volume_device = "/dev/disk/by-id/scsi-0DO_Volume_${local.volume_name}"
      })
    }]
  }
}

resource "digitalocean_ssh_key" "operator" {
  name       = "${var.name}-operator"
  public_key = var.ssh_public_key
}

resource "digitalocean_volume" "data" {
  region                  = var.region
  name                    = local.volume_name
  size                    = var.volume_gib
  initial_filesystem_type = "ext4"
  description             = "Crew persistent data; exclusive attachment and explicit restore/cutover required"
  lifecycle { prevent_destroy = true }
}

resource "digitalocean_droplet" "crew" {
  name              = var.name
  region            = var.region
  image             = tostring(var.image_id)
  size              = var.size
  ipv6              = true
  monitoring        = true
  graceful_shutdown = true
  ssh_keys          = [digitalocean_ssh_key.operator.fingerprint]
  user_data         = "#cloud-config\n${yamlencode(local.bootstrap)}"
  lifecycle { prevent_destroy = true }
}

# This is the only attachment owner; volume_ids is deliberately absent above.
resource "digitalocean_volume_attachment" "data" {
  droplet_id = digitalocean_droplet.crew.id
  volume_id  = digitalocean_volume.data.id
}

resource "digitalocean_reserved_ip" "public" { region = var.region }
resource "digitalocean_reserved_ip_assignment" "crew" {
  droplet_id = digitalocean_droplet.crew.id
  ip_address = digitalocean_reserved_ip.public.ip_address
}

resource "digitalocean_firewall" "crew" {
  name        = "${var.name}-ingress"
  droplet_ids = [digitalocean_droplet.crew.id]
  inbound_rule {
    protocol         = "tcp"
    port_range       = "22"
    source_addresses = sort(tolist(var.operator_cidrs))
  }
  dynamic "inbound_rule" {
    for_each = ["80", "443"]
    content {
      protocol         = "tcp"
      port_range       = inbound_rule.value
      source_addresses = ["0.0.0.0/0", "::/0"]
    }
  }
  dynamic "outbound_rule" {
    for_each = ["tcp", "udp"]
    content {
      protocol              = outbound_rule.value
      port_range            = "1-65535"
      destination_addresses = ["0.0.0.0/0", "::/0"]
    }
  }
  outbound_rule {
    protocol              = "icmp"
    destination_addresses = ["0.0.0.0/0", "::/0"]
  }
}

resource "digitalocean_spaces_bucket" "backups" {
  name          = var.backup_bucket
  region        = var.spaces_region
  acl           = "private"
  force_destroy = false
  versioning { enabled = true }
  lifecycle { prevent_destroy = true }
}

resource "digitalocean_record" "ipv4" {
  count  = var.dns_zone == null ? 0 : 1
  domain = var.dns_zone
  name   = local.dns_name
  type   = "A"
  value  = digitalocean_reserved_ip.public.ip_address
  ttl    = 300
}
resource "digitalocean_record" "ipv6" {
  count  = var.dns_zone == null ? 0 : 1
  domain = var.dns_zone
  name   = local.dns_name
  type   = "AAAA"
  value  = digitalocean_droplet.crew.ipv6_address
  ttl    = 300
}
