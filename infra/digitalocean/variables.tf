variable "name" {
  type        = string
  description = "Unique installation resource name."
  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,40}$", var.name))
    error_message = "Use 3–41 lowercase letters, digits or hyphens, beginning with a letter."
  }
}
variable "region" {
  type        = string
  description = "Explicit Droplet and block-volume region."
  validation {
    condition     = can(regex("^[a-z]{3}[0-9]+$", var.region))
    error_message = "Supply a DigitalOcean region slug."
  }
}
variable "image_id" {
  type        = number
  description = "Operator-reviewed numeric Ubuntu LTS image ID, pinned before plan/apply; rolling image slugs are not accepted."
  validation {
    condition     = var.image_id > 0 && floor(var.image_id) == var.image_id
    error_message = "Supply the exact positive numeric image ID selected for this region."
  }
}
variable "hostname" {
  type        = string
  description = "Operator-controlled public TLS hostname."
  validation {
    condition     = length(var.hostname) <= 253 && alltrue([for label in split(".", var.hostname) : length(label) <= 63]) && can(regex("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.hostname))
    error_message = "Supply a lowercase fully qualified hostname without a wildcard or trailing dot."
  }
}
variable "ssh_public_key" {
  type        = string
  description = "Public Ed25519 operator SSH key; never supply a private key. Import the resource if this key already exists in the account."
  validation {
    condition     = can(regex("^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\\r\\n]*)?$", var.ssh_public_key))
    error_message = "Supply a single-line public Ed25519 SSH key."
  }
}
variable "operator_cidrs" {
  type        = set(string)
  description = "IPv4/IPv6 operator networks allowed to SSH. Public /0 SSH access is rejected."
  validation {
    condition = length(var.operator_cidrs) > 0 && length(var.operator_cidrs) <= 32 && alltrue([
      for cidr in var.operator_cidrs : can(cidrhost(cidr, 0)) && try(tonumber(split("/", cidr)[1]) > 0, false)
    ])
    error_message = "Supply 1–32 explicit valid CIDRs, with no IPv4 or IPv6 /0 network."
  }
}
variable "size" {
  type        = string
  default     = "s-4vcpu-8gb"
  description = "Initial unbenchmarked capacity default; actual two-job and isolation qualification is required."
  validation {
    condition     = can(regex("^[a-z0-9-]+$", var.size))
    error_message = "Supply a size slug available in the selected region."
  }
}
variable "volume_gib" {
  type        = number
  default     = 100
  description = "Protected persistent data volume size in GiB."
  validation {
    condition     = var.volume_gib >= 100 && floor(var.volume_gib) == var.volume_gib
    error_message = "Use an integer volume size of at least 100 GiB."
  }
}
variable "spaces_region" {
  type        = string
  description = "Explicit Spaces backup region."
  validation {
    condition     = can(regex("^[a-z]{3}[0-9]+$", var.spaces_region))
    error_message = "Supply a Spaces region slug."
  }
}
variable "backup_bucket" {
  type        = string
  description = "Unique private Spaces backup bucket name."
  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.backup_bucket))
    error_message = "Use a 3–63 character lowercase bucket name."
  }
}
variable "dns_zone" {
  type        = string
  default     = null
  nullable    = true
  description = "Optional existing DO-managed DNS zone. Only the named host's A/AAAA records are managed."
  validation {
    condition     = var.dns_zone == null ? true : var.hostname == var.dns_zone || endswith(var.hostname, ".${var.dns_zone}")
    error_message = "The hostname must be the selected DNS zone or one of its subdomains."
  }
}
