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

run "null_volume" {
  command = plan
  variables { volume_gib = null }
}
