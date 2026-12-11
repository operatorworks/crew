package main

import (
	"bufio"
	"encoding/json"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"
	"testing"

	"github.com/hashicorp/hcl/v2"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
)

type terraformResource struct {
	Address string
	Values  map[string]any
	Change  struct {
		After        map[string]any
		AfterUnknown map[string]any `json:"after_unknown"`
	}
}

type terraformFrame struct {
	Run   string `json:"@testrun"`
	State *struct {
		Root struct {
			Resources []terraformResource
		} `json:"root_module"`
		Outputs map[string]struct {
			Value     any
			Sensitive bool
		}
	} `json:"test_state"`
	Plan *struct {
		Resources []terraformResource `json:"resource_changes"`
	} `json:"test_plan"`
}

// CI checks the source signatures and Go mocks. Qualification also compares
// independently generated frames from the pinned Terraform mock provider.
func TestTerraformFixtureFrames(t *testing.T) {
	path := os.Getenv("CREW_TERRAFORM_FIXTURE_FRAMES")
	if path == "" {
		t.Skip("set CREW_TERRAFORM_FIXTURE_FRAMES for optional Terraform qualification")
	}
	file, err := os.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	defer file.Close()
	modes := map[string]struct{ host, zone string }{
		"bootstrap_without_dns":  {"crew.example.com", ""},
		"only_named_dns_records": {"crew.example.com", "example.com"},
		"nested_dns":             {"nested.crew.example.com", "example.com"},
		"apex_dns":               {"crew.example.com", "crew.example.com"},
	}
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 64*1024), 16*1024*1024)
	seenState := false
	for scanner.Scan() {
		var frame terraformFrame
		if err := json.Unmarshal(scanner.Bytes(), &frame); err != nil {
			t.Fatal(err)
		}
		if frame.Run == "private_bootstrap_and_backups" && frame.State != nil {
			compareTerraformState(t, frame)
			seenState = true
		}
		if frame.Plan == nil {
			continue
		}
		mode, selected := modes[frame.Run]
		if !selected {
			continue
		}
		delete(modes, frame.Run)
		fields := maps.Clone(fixtureConfig)
		fields["hostname"] = mode.host
		wantRecords := 0
		if mode.zone != "" {
			fields["dns_zone"] = mode.zone
			wantRecords = 2
		}
		m, _ := requiredFixture(t, fixtureRun{config: publicConfig(t, fields), dropletID: fixtureDropletID})
		found := map[string]bool{}
		seenBootstrap := false
		for _, proposed := range frame.Plan.Resources {
			address := strings.TrimSuffix(proposed.Address, "[0]")
			switch address {
			case "digitalocean_droplet.crew":
				got := m.registrations[resources[address].key()].args.Inputs["userData"].StringValue()
				// Terraform omits user_data from the state frame. Planned user_data
				// carries the original YAML. Compare its semantics in each DNS mode.
				want, ok := proposed.Change.After["user_data"].(string)
				if !ok {
					t.Fatalf("%s: missing Terraform cloud-init plan input", frame.Run)
				}
				compareFixture(t, frame.Run+" cloud-init", bootstrapShape(t, got), bootstrapShape(t, want))
				seenBootstrap = true
			case "digitalocean_record.ipv4", "digitalocean_record.ipv6":
				if proposed.Address != address+"[0]" || found[address] {
					t.Errorf("%s: unexpected or repeated Terraform DNS record %s", frame.Run, proposed.Address)
					continue
				}
				registered, exists := m.registrations[resources[address].key()]
				if !exists {
					t.Errorf("%s: unexpected Terraform DNS record %s", frame.Run, address)
					continue
				}
				got := registered.args.Inputs.Mappable()
				wanted := map[string]any{}
				for _, key := range []string{"domain", "name", "type", "ttl", "value"} {
					if proposed.Change.AfterUnknown[key] == true {
						if key != "value" {
							t.Fatalf("%s %s: unexpected unknown field %s", frame.Run, address, key)
						}
						assertDNSReference(t, address)
						delete(got, key)
						continue
					}
					wanted[key] = proposed.Change.After[key]
				}
				compareFixture(t, frame.Run+" "+address, got, wanted)
				found[address] = true
			default:
				if strings.HasPrefix(proposed.Address, "digitalocean_record.") {
					t.Errorf("%s: unexpected Terraform DNS record %s", frame.Run, proposed.Address)
				}
			}
		}
		if len(found) != wantRecords || !seenBootstrap {
			t.Errorf("%s: expected %d DNS record changes and a cloud-init comparison; got %v and cloud-init=%t", frame.Run, wantRecords, found, seenBootstrap)
		}
	}
	if err := scanner.Err(); err != nil {
		t.Fatal(err)
	}
	if !seenState || len(modes) != 0 {
		t.Fatalf("missing fixture frames: state=%t, missing DNS modes=%v", seenState, slices.Sorted(maps.Keys(modes)))
	}
}

func assertDNSReference(t *testing.T, address string) {
	t.Helper()
	targets := map[string]string{
		"digitalocean_record.ipv4": "digitalocean_reserved_ip.public.ip_address",
		"digitalocean_record.ipv6": "digitalocean_droplet.crew.ipv6_address",
	}
	path := "../digitalocean/main.tf"
	raw := readTestFile(t, path)
	body, _, err := parseTerraform(path, raw)
	if err != nil {
		t.Fatal(err)
	}
	expression := declarations(t, body, "resource")[address].Attributes["value"].Expr
	traversal, diags := hcl.AbsTraversalForExpr(expression)
	if diags.HasErrors() {
		t.Fatalf("%s.value must be a resource reference: %s", address, diags)
	}
	steps := []string{traversal.RootName()}
	for _, step := range traversal[1:] {
		attr, ok := step.(hcl.TraverseAttr)
		if !ok {
			t.Fatalf("%s.value has a non-attribute reference step", address)
		}
		steps = append(steps, attr.Name)
	}
	if got := strings.Join(steps, "."); got != targets[address] {
		t.Errorf("%s.value = %s, expected %s", address, got, targets[address])
	}
}

func compareTerraformState(t *testing.T, frame terraformFrame) {
	t.Helper()
	m, exports := requiredFixture(t, fixtureRun{config: publicConfig(t, fixtureConfig), dropletID: fixtureDropletID})
	assertGraph(t, m, fixtureConfig["hostname"].(string), "", "")
	byAddress := map[string]map[string]any{}
	for _, r := range frame.State.Root.Resources {
		byAddress[r.Address] = r.Values
	}
	if len(byAddress) != len(m.registrations) {
		t.Fatalf("Terraform has %d resources, Pulumi has %d", len(byAddress), len(m.registrations))
	}
	// Only compare explicitly owned properties and computed values that feed
	// consumers. Computed identifiers and endpoint labels are fixture-specific.
	for address, values := range byAddress {
		reg, ok := m.registrations[resources[address].key()]
		if !ok {
			t.Fatalf("unmapped Terraform state resource: %s", address)
		}
		for key, got := range reg.args.Inputs.Mappable() {
			var want any
			switch key {
			case "userData":
				continue // The plan frames supply the original YAML.
			case "sshKeys":
				want = []any{byAddress["digitalocean_ssh_key.operator"]["fingerprint"]}
				compareFixture(t, address+".sshKeys Terraform fingerprint", values["ssh_keys"], want)
				want = []any{fixtureFingerprint}
			case "volumeId":
				compareFixture(t, address+".volumeId Terraform volume", values["volume_id"], byAddress["digitalocean_volume.data"]["id"])
				want = fixtureVolumeID
			case "versioning":
				blocks, ok := values["versioning"].([]any)
				if !ok || len(blocks) != 1 {
					t.Errorf("%s.versioning: expected one Terraform block, got %v", address, values["versioning"])
					continue
				}
				want = blocks[0]
			case "inboundRules":
				got = normalizedRules(t, address+".inboundRules", got)
				want = normalizedRules(t, address+".inbound_rule", values["inbound_rule"])
			case "outboundRules":
				got = normalizedRules(t, address+".outboundRules", got)
				want = normalizedRules(t, address+".outbound_rule", values["outbound_rule"])
			default:
				tfKey := terraformKey(key)
				var found bool
				want, found = values[tfKey]
				if !found {
					t.Errorf("%s.%s: Terraform attribute %s is absent", address, key, tfKey)
					continue
				}
			}
			compareFixture(t, address+"."+key, got, want)
		}
	}
	droplet := byAddress["digitalocean_droplet.crew"]
	if _, ok := m.registrations[resources["digitalocean_droplet.crew"].key()].args.Inputs[resource.PropertyKey("volumeIds")]; ok || len(droplet["volume_ids"].([]any)) != 0 {
		t.Error("Droplet unexpectedly owns volume attachment")
	}
	bucket := byAddress["digitalocean_spaces_bucket.backups"]
	locations := map[string]struct {
		tf      any
		goValue string
	}{
		"hostname":        {fixtureConfig["hostname"], fixtureConfig["hostname"].(string)},
		"public_ipv4":     {byAddress["digitalocean_reserved_ip.public"]["ip_address"], fixtureIPv4},
		"public_ipv6":     {droplet["ipv6_address"], fixtureIPv6},
		"volume_id":       {byAddress["digitalocean_volume.data"]["id"], fixtureVolumeID},
		"backup_endpoint": {bucket["endpoint"], fixtureEndpoint},
		"backup_bucket":   {bucket["name"], fixtureBucket},
	}
	if len(locations) != len(exports) || len(locations) != len(frame.State.Outputs) {
		t.Fatal("export counts differ")
	}
	for key, location := range locations {
		out, found := frame.State.Outputs[key]
		if !found || location.tf == nil {
			t.Errorf("%s: missing Terraform output or its source value", key)
			continue
		}
		if out.Sensitive {
			t.Errorf("%s: Terraform output must be public", key)
		}
		compareFixture(t, key+" Terraform output", out.Value, location.tf)
		compareFixture(t, key+" Pulumi output", exports[key], location.goValue)
	}
}

var upperCase = regexp.MustCompile(`[A-Z]`)

func terraformKey(key string) string {
	return strings.ToLower(upperCase.ReplaceAllString(key, "_$0"))
}

// Rules and their selectors are Terraform sets. Compare the whole rule with
// sorted selectors, treating provider-added null and empty fields as absent.
func normalizedRules(t *testing.T, field string, rules any) []string {
	t.Helper()
	entries, ok := rules.([]any)
	if !ok {
		t.Fatalf("%s: expected a rule list, got %v", field, rules)
	}
	var normalized []string
	for _, entry := range entries {
		rule, ok := entry.(map[string]any)
		if !ok {
			t.Fatalf("%s: expected a rule object, got %v", field, entry)
		}
		canonical := map[string]any{}
		for key, value := range rule {
			if value == nil {
				continue
			}
			if values, ok := value.([]any); ok {
				if len(values) == 0 {
					continue
				}
				ordered := slices.Clone(values)
				slices.SortFunc(ordered, func(a, b any) int {
					return strings.Compare(encodeConfig(t, a), encodeConfig(t, b))
				})
				value = ordered
			}
			canonical[terraformKey(key)] = value
		}
		normalized = append(normalized, encodeConfig(t, canonical))
	}
	slices.Sort(normalized)
	return normalized
}

func compareFixture(t *testing.T, field string, got, want any) {
	t.Helper()
	if encodeConfig(t, got) != encodeConfig(t, want) {
		t.Errorf("%s: got %v, want %v", field, got, want)
	}
}
