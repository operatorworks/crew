package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"math/big"
	"net/netip"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/pulumi/pulumi/sdk/v3/go/pulumi"
	"github.com/zclconf/go-cty/cty"
	"github.com/zclconf/go-cty/cty/convert"
	ctyjson "github.com/zclconf/go-cty/cty/json"
)

const project = "crew-digitalocean"
const installationKey = project + ":installation"

var credentialKeys = []string{"digitalocean:token", "digitalocean:spacesAccessId", "digitalocean:spacesSecretKey"}

type settings struct {
	Name, Region, Image, Hostname, SSHKey, Size, SpacesRegion, BackupBucket, DNSZone string
	OperatorCIDRs                                                                    []string
	VolumeGiB                                                                        int
}

type inputSpec struct {
	key      string
	kind     string
	fallback string // JSON; empty means required
	pattern  *regexp.Regexp
	message  string
}

var inputs = []inputSpec{
	{"name", "string", "", regexp.MustCompile("^[a-z][a-z0-9-]{2,40}$"), "Use 3–41 lowercase letters, digits or hyphens, beginning with a letter."},
	{"region", "string", "", regexp.MustCompile("^[a-z]{3}[0-9]+$"), "Supply a DigitalOcean region slug."},
	{"image_id", "number", "", nil, "Supply the exact positive numeric image ID selected for this region."},
	{"hostname", "string", "", regexp.MustCompile("^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$"), "Supply a lowercase fully qualified hostname without a wildcard or trailing dot."},
	{"ssh_public_key", "string", "", regexp.MustCompile("^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\\r\\n]*)?$"), "Supply a single-line public Ed25519 SSH key."},
	{"operator_cidrs", "set(string)", "", nil, "Supply 1–32 explicit valid CIDRs, with no IPv4 or IPv6 /0 network."},
	{"size", "string", "\"s-4vcpu-8gb\"", regexp.MustCompile("^[a-z0-9-]+$"), "Supply a size slug available in the selected region."},
	{"volume_gib", "number", `"100"`, nil, "Use an integer volume size of at least 100 GiB."},
	{"spaces_region", "string", "", regexp.MustCompile("^[a-z]{3}[0-9]+$"), "Supply a Spaces region slug."},
	{"backup_bucket", "string", "", regexp.MustCompile("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$"), "Use a 3–63 character lowercase bucket name."},
	{"dns_zone", "string", "null", nil, "The hostname must be the selected DNS zone or one of its subdomains."},
}

func loadSettings(ctx *pulumi.Context) (settings, error) {
	for _, key := range credentialKeys {
		if _, present := ctx.GetConfig(key); present {
			return settings{}, fmt.Errorf("%s must be supplied through the provider environment", key)
		}
	}
	if ctx.IsConfigSecret(installationKey) {
		return settings{}, fmt.Errorf("%s must be public", installationKey)
	}
	raw, _ := ctx.GetConfig(installationKey)
	return decodeSettings(raw)
}

func decodeSettings(raw string) (settings, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal([]byte(raw), &fields); err != nil || fields == nil {
		return settings{}, fmt.Errorf("%s must be a JSON object", installationKey)
	}
	values := make(map[string]string, len(inputs))
	var cidrs []string
	var volume int
	for _, spec := range inputs {
		field, present := fields[spec.key]
		delete(fields, spec.key)
		if !present {
			field = json.RawMessage(spec.fallback)
		}
		invalid := fmt.Errorf("%s: %s", spec.key, spec.message)
		if bytes.Equal(field, []byte("null")) && spec.key == "dns_zone" {
			continue
		}
		switch spec.kind {
		case "string":
			if ambiguousNumericString(field) {
				return settings{}, fmt.Errorf("%s: quote numeric text to preserve its exact value through Pulumi", spec.key)
			}
			value, ok := primitiveString(field)
			if !ok || value == "" || (spec.pattern != nil && !spec.pattern.MatchString(value)) {
				return settings{}, invalid
			}
			values[spec.key] = value
		case "number":
			if len(field) != 0 && field[0] != '"' && !bytes.Equal(field, []byte("null")) {
				return settings{}, fmt.Errorf("%s must be a quoted decimal string", spec.key)
			}
			value, ok := positiveInteger(field)
			if !ok {
				return settings{}, invalid
			}
			if spec.key == "image_id" {
				values[spec.key] = value.String()
			} else {
				if value.Cmp(big.NewInt(100)) < 0 {
					return settings{}, invalid
				}
				volume, ok = propertyInt(value)
				if !ok {
					return settings{}, fmt.Errorf("%s cannot be represented exactly by Go and Pulumi", spec.key)
				}
			}
		case "set(string)":
			var list []json.RawMessage
			if err := json.Unmarshal(field, &list); err != nil {
				return settings{}, invalid
			}
			unique := make(map[string]struct{}, len(list))
			for _, item := range list {
				cidr, ok := primitiveString(item)
				if !ok || !validCIDR(cidr) {
					return settings{}, invalid
				}
				unique[cidr] = struct{}{}
			}
			if len(unique) == 0 || len(unique) > 32 {
				return settings{}, invalid
			}
			for cidr := range unique {
				cidrs = append(cidrs, cidr)
			}
			slices.Sort(cidrs)
		}
	}
	if len(fields) != 0 {
		return settings{}, fmt.Errorf("%s contains an unknown key", installationKey)
	}
	hostname, zone := values["hostname"], values["dns_zone"]
	if len(hostname) > 253 || slices.ContainsFunc(strings.Split(hostname, "."), func(label string) bool { return len(label) > 63 }) {
		return settings{}, inputError("hostname")
	}
	if zone != "" && zone != hostname && !strings.HasSuffix(hostname, "."+zone) {
		return settings{}, inputError("dns_zone")
	}
	return settings{
		Name: values["name"], Region: values["region"], Image: values["image_id"],
		Hostname: hostname, SSHKey: values["ssh_public_key"], OperatorCIDRs: cidrs,
		Size: values["size"], VolumeGiB: volume, SpacesRegion: values["spaces_region"],
		BackupBucket: values["backup_bucket"], DNSZone: zone,
	}, nil
}

func inputError(key string) error {
	for _, spec := range inputs {
		if spec.key == key {
			return fmt.Errorf("%s: %s", key, spec.message)
		}
	}
	panic("unknown input spec: " + key)
}

func primitiveString(raw json.RawMessage) (string, bool) {
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return "", false
	}
	kind := cty.Number
	switch raw[0] {
	case '"':
		kind = cty.String
	case 't', 'f':
		kind = cty.Bool
	}
	value, err := ctyjson.Unmarshal(raw, kind)
	if err != nil {
		return "", false
	}
	converted, err := convert.Convert(value, cty.String)
	if err != nil {
		return "", false
	}
	return converted.AsString(), true
}

func ambiguousNumericString(raw json.RawMessage) bool {
	if len(raw) == 0 || (raw[0] != '-' && (raw[0] < '0' || raw[0] > '9')) {
		return false
	}
	// Beyond the safe integer range a JSON number may already be a
	// rounded neighbor from YAML. Accept the exact spelling as a string.
	value, err := strconv.ParseFloat(string(raw), 64)
	return err != nil || value >= 1<<53 || value <= -(1<<53)
}

var decimal = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

func positiveInteger(raw json.RawMessage) (*big.Int, bool) {
	var str string
	if json.Unmarshal(raw, &str) != nil || !decimal.MatchString(str) {
		return nil, false
	}
	value, err := cty.ParseNumberVal(str)
	if err != nil || value.AsBigFloat().IsInf() {
		return nil, false
	}
	// Check the source fraction before crossing either numeric representation.
	exact, ok := new(big.Rat).SetString(str)
	if !ok || !exact.IsInt() || exact.Sign() <= 0 {
		return nil, false
	}
	return exact.Num(), true
}

func propertyInt(value *big.Int) (int, bool) {
	if !value.IsInt64() {
		return 0, false
	}
	n := value.Int64()
	if int64(int(n)) != n {
		return 0, false
	}
	rounded, _ := big.NewFloat(float64(n)).Int(nil)
	return int(n), rounded.Cmp(value) == 0
}

var digits = regexp.MustCompile(`^[0-9]+$`)

func validCIDR(cidr string) bool {
	addr, prefix, ok := strings.Cut(cidr, "/")
	if !ok || !digits.MatchString(prefix) {
		return false
	}
	prefix = strings.TrimLeft(prefix, "0")
	if strings.Contains(addr, ".") {
		head, tail := "", addr
		if colon := strings.LastIndexByte(addr, ':'); colon >= 0 {
			head, tail = addr[:colon+1], addr[colon+1:]
		}
		octets := strings.Split(tail, ".")
		for i, octet := range octets {
			if !digits.MatchString(octet) {
				return false
			}
			n, err := strconv.ParseUint("0"+strings.TrimLeft(octet, "0"), 10, 8)
			if err != nil {
				return false
			}
			octets[i] = strconv.FormatUint(n, 10)
		}
		addr = head + strings.Join(octets, ".")
	}
	// Terraform accepts redundant zeros in IPv6 hextets as well as IPv4
	// octets. Keep empty groups (compression) and the dotted tail intact.
	if strings.Contains(addr, ":") {
		groups := strings.Split(addr, ":")
		for i, group := range groups {
			if len(group) > 4 && !strings.Contains(group, ".") {
				groups[i] = strings.TrimLeft(group, "0")
				if groups[i] == "" {
					groups[i] = "0"
				}
			}
		}
		addr = strings.Join(groups, ":")
	}
	_, err := netip.ParsePrefix(addr + "/" + prefix)
	return err == nil
}
