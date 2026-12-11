package main

import (
	"bufio"
	"encoding/json"
	"maps"
	"os"
	"slices"
	"strings"
	"testing"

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
			Value     string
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
		fields["hostname"], fields["dns_zone"] = mode.host, mode.zone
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
				got := m.registrations[resources[address].key()].args.Inputs.Mappable()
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
			}
		}
		if len(found) != 2 || !seenBootstrap {
			t.Errorf("%s: expected two DNS record changes and a cloud-init comparison; got %v and cloud-init=%t", frame.Run, found, seenBootstrap)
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
	if got := string(expression.Range().SliceBytes(raw)); got != targets[address] {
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
	fields := map[string]string{
		"publicKey": "public_key", "initialFilesystemType": "initial_filesystem_type",
		"gracefulShutdown": "graceful_shutdown", "ipAddress": "ip_address",
		"dropletId": "droplet_id", "dropletIds": "droplet_ids", "forceDestroy": "force_destroy",
	}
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
				want = values["versioning"].([]any)[0]
			case "inboundRules":
				got = normalizedRules(t, got, "portRange", "sourceAddresses")
				want = normalizedRules(t, values["inbound_rule"], "port_range", "source_addresses")
			case "outboundRules":
				got = normalizedRules(t, got, "portRange", "destinationAddresses")
				want = normalizedRules(t, values["outbound_rule"], "port_range", "destination_addresses")
			default:
				tfKey := fields[key]
				if tfKey == "" {
					tfKey = key
				}
				want = values[tfKey]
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
		out := frame.State.Outputs[key]
		if out.Sensitive || location.tf == nil || out.Value != location.tf || exports[key] != location.goValue {
			t.Errorf("%s: export differs from the provider or config value for its role", key)
		}
	}
}

// Rule collections are Terraform sets. Keep the rules and addresses comparable
// without depending on the mock provider's choice of iteration order.
func normalizedRules(t *testing.T, rules any, portKey, addressKey string) []string {
	t.Helper()
	var normalized []string
	for _, entry := range rules.([]any) {
		rule := entry.(map[string]any)
		addresses := append([]any(nil), rule[addressKey].([]any)...)
		slices.SortFunc(addresses, func(a, b any) int { return strings.Compare(a.(string), b.(string)) })
		normalized = append(normalized, encodeConfig(t, []any{rule["protocol"], rule[portKey], addresses}))
	}
	slices.Sort(normalized)
	return normalized
}

func compareFixture(t *testing.T, field string, got, want any) {
	t.Helper()
	if encodeConfig(t, got) != encodeConfig(t, want) {
		t.Errorf("%s: Pulumi %v differs from Terraform %v", field, got, want)
	}
}
