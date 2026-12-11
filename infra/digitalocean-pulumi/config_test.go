package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
	"strings"
	"testing"
)

func TestConfigDefaults(t *testing.T) {
	s, err := decodeSettings(encodeConfig(t, fixtureConfig))
	if err != nil {
		t.Fatal(err)
	}
	if s.Size != "s-4vcpu-8gb" || s.VolumeGiB != 100 || s.DNSZone != "" {
		t.Fatalf("wrong optional defaults: %+v", s)
	}
}

func TestConfigOverrides(t *testing.T) {
	fields := maps.Clone(fixtureConfig)
	fields["name"] = true
	fields["size"] = json.Number("1e3")
	fields["image_id"] = "9007199254740993"
	fields["backup_bucket"] = "9007199254740993"
	fields["volume_gib"] = "1.25e2"
	fields["dns_zone"] = nil
	fields["operator_cidrs"] = []string{"2001:db8::1/0128", "192.0.2.19/024", "::00ffff:010.000.000.001/0128", "010.000.000.001/24", "192.0.2.19/024", "02001:db8::/32", "0:0:0:0:0:0:0:00001/128"}
	m, outputs := requiredFixture(t, fixtureRun{config: publicConfig(t, fields), dropletID: fixtureDropletID})
	assertExports(t, outputs, "crew.example.com")
	droplet := m.registrations[resources["digitalocean_droplet.crew"].key()].args.Inputs
	if droplet["name"].StringValue() != "true" || droplet["size"].StringValue() != "1000" || droplet["image"].StringValue() != "9007199254740993" {
		t.Fatal("primitive conversion or exact image ID lost before registration")
	}
	volume := m.registrations[resources["digitalocean_volume.data"].key()].args.Inputs
	if volume["size"].NumberValue() != 125 {
		t.Fatal("integral exponent volume override lost before registration")
	}
	bucket := m.registrations[resources["digitalocean_spaces_bucket.backups"].key()].args.Inputs
	if bucket["name"].StringValue() != "9007199254740993" {
		t.Fatal("quoted numeric bucket name lost precision before registration")
	}
	firewall := m.registrations[resources["digitalocean_firewall.crew"].key()].args.Inputs
	raw := firewall["inboundRules"].ArrayValue()[0].ObjectValue()["sourceAddresses"].ArrayValue()
	var got []string
	for _, address := range raw {
		got = append(got, address.StringValue())
	}
	if !slices.Equal(got, []string{"010.000.000.001/24", "02001:db8::/32", "0:0:0:0:0:0:0:00001/128", "192.0.2.19/024", "2001:db8::1/0128", "::00ffff:010.000.000.001/0128"}) {
		t.Fatalf("operator CIDRs changed: %v", got)
	}
	if len(m.registrations) != 8 {
		t.Error("explicit null unexpectedly enabled DNS")
	}
}

func TestConfigBoundaryValues(t *testing.T) {
	fields := maps.Clone(fixtureConfig)
	fields["name"] = strings.Repeat("a", 41)
	fields["backup_bucket"] = strings.Repeat("a", 63)
	fields["hostname"] = strings.Join([]string{strings.Repeat("a", 63), strings.Repeat("b", 63), strings.Repeat("c", 63), strings.Repeat("d", 61)}, ".")
	fields["image_id"] = "1e3"
	fields["volume_gib"] = "100.0"
	cidrs := make([]string, 32)
	for i := range cidrs {
		cidrs[i] = fmt.Sprintf("192.0.2.%d/32", i)
	}
	fields["operator_cidrs"] = cidrs
	s, err := decodeSettings(encodeConfig(t, fields))
	if err != nil {
		t.Fatal(err)
	}
	if s.Image != "1000" || s.VolumeGiB != 100 || len(s.OperatorCIDRs) != 32 {
		t.Fatalf("incorrect boundary conversions: %+v", s)
	}
}

func TestConfigRejectsBeforeRegistration(t *testing.T) {
	for _, key := range []string{"name", "region", "image_id", "hostname", "ssh_public_key", "operator_cidrs", "spaces_region", "backup_bucket"} {
		t.Run("missing "+key, func(t *testing.T) {
			fields := maps.Clone(fixtureConfig)
			delete(fields, key)
			assertNoRegistrations(t, fixtureRun{config: publicConfig(t, fields)}, key)
		})
	}
	for _, raw := range []string{"null", "[]", "{", "true"} {
		assertNoRegistrations(t, fixtureRun{config: map[string]string{installationKey: raw}}, "JSON object")
	}
	many := make([]string, 33)
	for i := range many {
		many[i] = fmt.Sprintf("192.0.2.%d/32", i)
	}
	for _, tc := range []struct {
		key        string
		value      any
		diagnostic string
	}{
		{"unexpected", "value", "unknown key"},
		{"name", "ab", "name"},
		{"name", strings.Repeat("a", 42), "name"},
		{"name", []string{"crew"}, "name"},
		{"region", "NYC3", "region"},
		{"image_id", "0", "image_id"},
		{"image_id", "-123", "image_id"},
		{"image_id", "1.01", "image_id"},
		{"image_id", "0x10", "image_id"},
		{"image_id", "1e2147483648", "image_id"},
		{"image_id", json.Number("9007199254740993"), "quoted decimal"},
		{"image_id", "ubuntu", "image_id"},
		{"hostname", "EXAMPLE.com", "hostname"},
		{"hostname", "crew.example.com.", "hostname"},
		{"hostname", strings.Repeat("a", 64) + ".example.com", "hostname"},
		{"hostname", strings.Repeat(strings.Repeat("a", 63)+".", 4) + "example", "hostname"},
		{"ssh_public_key", fixtureKey + "\n", "ssh_public_key"},
		{"ssh_public_key", "ssh-rsa AAAA", "ssh_public_key"},
		{"operator_cidrs", "192.0.2.0/24", "operator_cidrs"},
		{"operator_cidrs", []string{}, "operator_cidrs"},
		{"operator_cidrs", many, "operator_cidrs"},
		{"operator_cidrs", []string{"192.0.2.0/0"}, "operator_cidrs"},
		{"operator_cidrs", []string{"2001:db8::/00"}, "operator_cidrs"},
		{"operator_cidrs", []string{"::/0"}, "operator_cidrs"},
		{"operator_cidrs", []string{"192.0.2.0/+24"}, "operator_cidrs"},
		{"operator_cidrs", []string{"192.0.2.0/-24"}, "operator_cidrs"},
		{"operator_cidrs", []string{"::/129"}, "operator_cidrs"},
		{"operator_cidrs", []string{"10000::/128"}, "operator_cidrs"},
		{"operator_cidrs", []string{"::ffff:256.0.0.1/128"}, "operator_cidrs"},
		{"operator_cidrs", []any{nil}, "operator_cidrs"},
		{"size", nil, "size"},
		{"size", "", "size"},
		{"volume_gib", nil, "volume_gib"},
		{"volume_gib", 100, "quoted decimal"},
		{"volume_gib", "99", "volume_gib"},
		{"volume_gib", "100.01", "volume_gib"},
		{"volume_gib", "9007199254740993", "represented exactly"},
		{"volume_gib", "9223372036854775808", "represented exactly"},
		{"spaces_region", "nyc", "spaces_region"},
		{"backup_bucket", "-crew", "backup_bucket"},
		{"backup_bucket", json.Number("9007199254740992"), "quote numeric text"},
		{"dns_zone", "", "dns_zone"},
		{"dns_zone", "example.org", "dns_zone"},
		{"dns_zone", "ew.example.com", "dns_zone"},
	} {
		t.Run(fmt.Sprintf("%s=%v", tc.key, tc.value), func(t *testing.T) {
			fields := maps.Clone(fixtureConfig)
			fields[tc.key] = tc.value
			assertNoRegistrations(t, fixtureRun{config: publicConfig(t, fields)}, tc.diagnostic)
		})
	}
}
