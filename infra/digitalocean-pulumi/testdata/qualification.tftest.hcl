# Append to the disposable copy of tests/installation.tftest.hcl.

run "bootstrap_without_dns" {
  command = plan
}

run "nested_dns" {
  command = plan
  variables {
    hostname = "nested.crew.example.com"
    dns_zone = "example.com"
  }
}
run "apex_dns" {
  command = plan
  variables { dns_zone = "crew.example.com" }
}
run "coercion_and_cidr_spellings" {
  command = plan
  variables {
    name           = true
    size           = 1e3
    image_id       = "1e3"
    volume_gib     = "1.25e2"
    operator_cidrs = ["2001:db8::1/0128", "192.0.2.19/024", "::00ffff:010.000.000.001/0128", "010.000.000.001/24", "192.0.2.19/024", "02001:db8::/32", "0:0:0:0:0:0:0:00001/128"]
    dns_zone       = null
  }
  assert {
    condition     = digitalocean_droplet.crew.name == "true" && digitalocean_droplet.crew.size == "1000" && digitalocean_droplet.crew.image == "1000" && digitalocean_volume.data.size == 125
    error_message = "Primitive coercions must render exact values."
  }
}
run "lossless_image" {
  command = plan
  variables { image_id = "9007199254740993" }
  assert {
    condition     = digitalocean_droplet.crew.image == "9007199254740993"
    error_message = "Image ID lost precision."
  }
}
run "fractional_image" {
  command = plan
  variables { image_id = "1.5" }
  expect_failures = [var.image_id]
}
run "fractional_volume" {
  command = plan
  variables { volume_gib = "100.1" }
  expect_failures = [var.volume_gib]
}
run "null_size" {
  command = plan
  variables { size = null }
  expect_failures = [var.size]
}
run "signed_prefix" {
  command = plan
  variables { operator_cidrs = ["192.0.2.0/+24"] }
  expect_failures = [var.operator_cidrs]
}
run "zero_spelling" {
  command = plan
  variables { operator_cidrs = ["2001:db8::/00"] }
  expect_failures = [var.operator_cidrs]
}
