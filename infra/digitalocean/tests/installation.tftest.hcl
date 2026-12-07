mock_provider "digitalocean" {
  mock_resource "digitalocean_droplet" {
    defaults = { id = "123456789", ipv6_address = "2001:db8::1" }
  }
  mock_resource "digitalocean_reserved_ip" {
    defaults = { ip_address = "203.0.113.10" }
  }
}

variables {
  name           = "crew-fixture"
  region         = "nyc3"
  image_id       = 123456789
  hostname       = "crew.example.com"
  ssh_public_key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZpeHR1cmVPbmx5Tm9MaXZlQWNjZXNzS2V5 fixture-only"
  operator_cidrs = ["192.0.2.0/24", "2001:db8::/64"]
  spaces_region  = "nyc3"
  backup_bucket  = "crew-fixture-backups"
}

run "private_bootstrap_and_backups" {
  command = apply
  assert {
    condition     = digitalocean_spaces_bucket.backups.acl == "private" && !digitalocean_spaces_bucket.backups.force_destroy
    error_message = "Backups must remain private and protected from nonempty deletion."
  }
  assert {
    condition     = digitalocean_volume.data.size == 100 && digitalocean_volume.data.initial_filesystem_type == "ext4"
    error_message = "Preserve the explicit persistent filesystem and baseline capacity."
  }
  assert {
    condition     = length(digitalocean_record.ipv4) == 0 && length(digitalocean_record.ipv6) == 0
    error_message = "DNS management must be opt-in."
  }
  assert {
    condition = alltrue([
      for rule in digitalocean_firewall.crew.inbound_rule :
      rule.port_range == "22" ? toset(rule.source_addresses) == var.operator_cidrs : contains(["80", "443"], rule.port_range)
    ])
    error_message = "Only operator SSH and public HTTP/HTTPS may enter the VM."
  }
  assert {
    condition     = startswith(digitalocean_droplet.crew.user_data, "#cloud-config\n") && !strcontains(digitalocean_droplet.crew.user_data, "CREW_FIXTURE_SECRET_SENTINEL")
    error_message = "Bootstrap must contain only public configuration, not provider environment credentials."
  }
}

run "only_named_dns_records" {
  command = plan
  variables { dns_zone = "example.com" }
  assert {
    condition     = digitalocean_record.ipv4[0].name == "crew" && digitalocean_record.ipv6[0].name == "crew"
    error_message = "DNS management must remain limited to the selected hostname."
  }
}

run "reject_world_ssh" {
  command = plan
  variables { operator_cidrs = ["0.0.0.0/0", "::/0"] }
  expect_failures = [var.operator_cidrs]
}
run "reject_rolling_or_invalid_image" {
  command = plan
  variables { image_id = 0 }
  expect_failures = [var.image_id]
}
run "reject_unrelated_dns_zone" {
  command = plan
  variables { dns_zone = "other.example" }
  expect_failures = [var.dns_zone]
}
