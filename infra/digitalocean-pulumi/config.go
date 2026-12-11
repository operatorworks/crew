package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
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
	kind     cty.Type
	fallback string // JSON; empty means required
	message  string
	decode   func(*settings, json.RawMessage) error
}

var invalidInput = errors.New("invalid input")

var inputs = []inputSpec{
	textInput("name", "", "Use 3–41 lowercase letters, digits or hyphens, beginning with a letter.",
		func(s *settings) *string { return &s.Name }, matches(`^[a-z][a-z0-9-]{2,40}$`)),
	textInput("region", "", "Supply a DigitalOcean region slug.",
		func(s *settings) *string { return &s.Region }, matches(`^[a-z]{3}[0-9]+$`)),
	numberInput("image_id", "", "Supply the exact positive numeric image ID selected for this region.",
		func(s *settings, number *big.Int) error {
			s.Image = number.String()
			return nil
		}),
	textInput("hostname", "", "Supply a lowercase fully qualified hostname without a wildcard or trailing dot.",
		func(s *settings) *string { return &s.Hostname }, validHostname),
	textInput("ssh_public_key", "", "Supply a single-line public Ed25519 SSH key.",
		func(s *settings) *string { return &s.SSHKey }, matches(`^ssh-ed25519 [A-Za-z0-9+/]+={0,2}( [^\r\n]*)?$`)),
	{"operator_cidrs", cty.Set(cty.String), "", "Supply 1–32 explicit valid CIDRs, with no IPv4 or IPv6 /0 network.", decodeCIDRs},
	textInput("size", `"s-4vcpu-8gb"`, "Supply a size slug available in the selected region.",
		func(s *settings) *string { return &s.Size }, matches(`^[a-z0-9-]+$`)),
	numberInput("volume_gib", `"100"`, "Use an integer volume size of at least 100 GiB.", decodeVolume),
	textInput("spaces_region", "", "Supply a Spaces region slug.",
		func(s *settings) *string { return &s.SpacesRegion }, matches(`^[a-z]{3}[0-9]+$`)),
	textInput("backup_bucket", "", "Use a 3–63 character lowercase bucket name.",
		func(s *settings) *string { return &s.BackupBucket }, matches(`^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$`)),
	// The zone validator reads the hostname decoded earlier in the table.
	textInput("dns_zone", "null", "The hostname must be the selected DNS zone or one of its subdomains.",
		func(s *settings) *string { return &s.DNSZone }, func(s *settings, zone string) bool {
			return s.Hostname == zone || strings.HasSuffix(s.Hostname, "."+zone)
		}),
}

func textInput(key, fallback, message string, field func(*settings) *string, valid func(*settings, string) bool) inputSpec {
	return inputSpec{key, cty.String, fallback, message, func(s *settings, raw json.RawMessage) error {
		if ambiguousNumericString(raw) {
			return errors.New("quote numeric text to preserve its exact value through Pulumi")
		}
		value, ok := primitiveString(raw)
		if !ok || value == "" || !valid(s, value) {
			return invalidInput
		}
		*field(s) = value
		return nil
	}}
}

func numberInput(key, fallback, message string, assign func(*settings, *big.Int) error) inputSpec {
	return inputSpec{key, cty.Number, fallback, message, func(s *settings, raw json.RawMessage) error {
		if len(raw) != 0 && raw[0] != '"' && !bytes.Equal(raw, []byte("null")) {
			return errors.New("must be a quoted decimal string")
		}
		value, ok := positiveInteger(raw)
		if !ok {
			return invalidInput
		}
		return assign(s, value)
	}}
}

func matches(pattern string) func(*settings, string) bool {
	re := regexp.MustCompile(pattern)
	return func(_ *settings, value string) bool { return re.MatchString(value) }
}

var hostnamePattern = regexp.MustCompile(`^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$`)

func validHostname(_ *settings, hostname string) bool {
	return len(hostname) <= 253 && hostnamePattern.MatchString(hostname) &&
		!slices.ContainsFunc(strings.Split(hostname, "."), func(label string) bool { return len(label) > 63 })
}

func decodeVolume(s *settings, number *big.Int) error {
	if number.Cmp(big.NewInt(100)) < 0 {
		return invalidInput
	}
	gib, ok := propertyInt(number)
	if !ok {
		return errors.New("cannot be represented exactly by Go and Pulumi")
	}
	s.VolumeGiB = gib
	return nil
}

func decodeCIDRs(s *settings, raw json.RawMessage) error {
	var list []json.RawMessage
	if err := json.Unmarshal(raw, &list); err != nil {
		return invalidInput
	}
	unique := make(map[string]struct{}, len(list))
	for _, item := range list {
		cidr, ok := primitiveString(item)
		if !ok || !validCIDR(cidr) {
			return invalidInput
		}
		unique[cidr] = struct{}{}
	}
	if len(unique) == 0 || len(unique) > 32 {
		return invalidInput
	}
	s.OperatorCIDRs = slices.Sorted(maps.Keys(unique))
	return nil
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
	var result settings
	for _, spec := range inputs {
		field, present := fields[spec.key]
		delete(fields, spec.key)
		if !present {
			field = json.RawMessage(spec.fallback)
		}
		if bytes.Equal(field, []byte("null")) && spec.fallback == "null" {
			continue
		}
		if err := spec.decode(&result, field); err != nil {
			if err == invalidInput {
				return settings{}, fmt.Errorf("%s: %s", spec.key, spec.message)
			}
			return settings{}, fmt.Errorf("%s: %w", spec.key, err)
		}
	}
	if len(fields) != 0 {
		return settings{}, fmt.Errorf("%s contains an unknown key", installationKey)
	}
	return result, nil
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
	if !finiteTerraformNumber(str) {
		return nil, false
	}
	// cty limits the exponent but rounds the significand. Check integrality
	// and render the decimal spelling from the original digits.
	exact, ok := new(big.Rat).SetString(str)
	if !ok || !exact.IsInt() || exact.Sign() <= 0 {
		return nil, false
	}
	return exact.Num(), true
}

func finiteTerraformNumber(str string) bool {
	value, err := cty.ParseNumberVal(str)
	return err == nil && !value.AsBigFloat().IsInf()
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
