terraform {
  required_version = "= 1.17.3"
  required_providers {
    digitalocean = {
      source  = "digitalocean/digitalocean"
      version = "= 2.109.0"
    }
  }
}

# DIGITALOCEAN_TOKEN and SPACES_ACCESS_KEY_ID/SPACES_SECRET_ACCESS_KEY are
# provider environment inputs. No credential is a Terraform variable/resource.
provider "digitalocean" {}
