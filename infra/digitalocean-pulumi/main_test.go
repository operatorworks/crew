package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/pulumi/pulumi/sdk/v3/go/common/resource"
	"github.com/pulumi/pulumi/sdk/v3/go/common/resource/plugin"
	"github.com/pulumi/pulumi/sdk/v3/go/pulumi"
	"github.com/pulumi/pulumi/sdk/v3/go/pulumi/internals"
	"gopkg.in/yaml.v3"
)

const fixtureKey = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIEZpeHR1cmVPbmx5Tm9MaXZlQWNjZXNzS2V5 fixture-only"
const fixtureIPv4 = "203.0.113.10"
const fixtureIPv6 = "2001:db8::1"
const fixtureFingerprint = "aa:bb:cc:dd"
const fixtureBucket = "returned-crew-bucket"
const fixtureEndpoint = "returned.spaces.example"
const fixtureDropletID = "123456789"
const fixtureVolumeID = "fixture-volume-id"

var fixtureConfig = map[string]any{
	"name": "crew-fixture", "region": "nyc3", "image_id": "123456789",
	"hostname": "crew.example.com", "ssh_public_key": fixtureKey,
	"operator_cidrs": []string{"192.0.2.0/24", "2001:db8::/64"},
	"spaces_region":  "nyc3", "backup_bucket": "crew-fixture-backups",
}

var sentinels = map[string]string{
	"DIGITALOCEAN_TOKEN":       "CREW_FIXTURE_SECRET_SENTINEL_DO",
	"SPACES_ACCESS_KEY_ID":     "CREW_FIXTURE_SECRET_SENTINEL_SPACES_ID",
	"SPACES_SECRET_ACCESS_KEY": "CREW_FIXTURE_SECRET_SENTINEL_SPACES_SECRET",
}

type fixtureResource struct {
	token, name string
	protect     bool
}

var resources = map[string]fixtureResource{
	"digitalocean_ssh_key.operator":            {"digitalocean:index/sshKey:SshKey", "operator", false},
	"digitalocean_volume.data":                 {"digitalocean:index/volume:Volume", "data", true},
	"digitalocean_droplet.crew":                {"digitalocean:index/droplet:Droplet", "crew", true},
	"digitalocean_volume_attachment.data":      {"digitalocean:index/volumeAttachment:VolumeAttachment", "data", false},
	"digitalocean_reserved_ip.public":          {"digitalocean:index/reservedIp:ReservedIp", "public", false},
	"digitalocean_reserved_ip_assignment.crew": {"digitalocean:index/reservedIpAssignment:ReservedIpAssignment", "crew", false},
	"digitalocean_firewall.crew":               {"digitalocean:index/firewall:Firewall", "crew", false},
	"digitalocean_spaces_bucket.backups":       {"digitalocean:index/spacesBucket:SpacesBucket", "backups", true},
	"digitalocean_record.ipv4":                 {"digitalocean:index/dnsRecord:DnsRecord", "ipv4", false},
	"digitalocean_record.ipv6":                 {"digitalocean:index/dnsRecord:DnsRecord", "ipv6", false},
}

func (r fixtureResource) key() string { return r.token + "::" + r.name }

type registration struct {
	args  pulumi.MockResourceArgs
	state resource.PropertyMap
}

type fixtureMonitor struct {
	mu            sync.Mutex
	registrations map[string]registration
	dropletID     string
}

func (m *fixtureMonitor) Call(args pulumi.MockCallArgs) (resource.PropertyMap, error) {
	return nil, fmt.Errorf("unexpected provider invoke %s", args.Token)
}

func (m *fixtureMonitor) NewResource(args pulumi.MockResourceArgs) (string, resource.PropertyMap, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := args.TypeToken + "::" + args.Name
	if _, exists := m.registrations[key]; exists {
		return "", nil, fmt.Errorf("duplicate registration %s", key)
	}
	id := "fixture-" + args.Name
	state := args.Inputs.Copy()
	switch args.TypeToken {
	case resources["digitalocean_ssh_key.operator"].token:
		state["fingerprint"] = resource.NewStringProperty(fixtureFingerprint)
	case resources["digitalocean_volume.data"].token:
		id = fixtureVolumeID
	case resources["digitalocean_droplet.crew"].token:
		id = m.dropletID
		state["ipv6Address"] = resource.NewStringProperty(fixtureIPv6)
	case resources["digitalocean_reserved_ip.public"].token:
		state["ipAddress"] = resource.NewStringProperty(fixtureIPv4)
	case resources["digitalocean_spaces_bucket.backups"].token:
		state["name"] = resource.NewStringProperty(fixtureBucket)
		state["endpoint"] = resource.NewStringProperty(fixtureEndpoint)
	}
	m.registrations[key] = registration{args, state}
	return id, state, nil
}

func encodeConfig(t *testing.T, fields any) string {
	t.Helper()
	raw, err := json.Marshal(fields)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

type fixtureRun struct {
	config     map[string]string
	secretKeys []string
	root       string
	dryRun     bool
	dropletID  string
}

func runFixture(t *testing.T, f fixtureRun) (*fixtureMonitor, map[string]string, error) {
	t.Helper()
	if f.root == "" {
		var err error
		f.root, err = os.Getwd()
		if err != nil {
			t.Fatal(err)
		}
	}
	monitor := &fixtureMonitor{registrations: make(map[string]registration), dropletID: f.dropletID}
	exports := map[string]string{}
	err := pulumi.RunErr(func(ctx *pulumi.Context) error {
		if err := run(ctx); err != nil {
			return err
		}
		for name, input := range ctx.GetCurrentExportMap() {
			result, err := internals.UnsafeAwaitOutput(ctx.Context(), pulumi.ToOutput(input))
			if err != nil {
				return err
			}
			if !result.Known || result.Secret {
				return fmt.Errorf("export %s must be known and public", name)
			}
			exports[name] = fmt.Sprint(result.Value)
		}
		return nil
	}, pulumi.WithMocks(project, "fixture", monitor), func(info *pulumi.RunInfo) {
		info.Config = f.config
		info.ConfigSecretKeys = f.secretKeys
		info.RootDirectory = f.root
		info.DryRun = f.dryRun
	})
	return monitor, exports, err
}

func publicConfig(t *testing.T, fields map[string]any) map[string]string {
	t.Helper()
	return map[string]string{installationKey: encodeConfig(t, fields)}
}

func requiredFixture(t *testing.T, f fixtureRun) (*fixtureMonitor, map[string]string) {
	t.Helper()
	m, outputs, err := runFixture(t, f)
	if err != nil {
		t.Fatal(err)
	}
	return m, outputs
}

func TestResourceGraph(t *testing.T) {
	for _, mode := range []struct{ name, host, zone, relative string }{
		{"absent", "crew.example.com", "", ""},
		{"subdomain", "nested.crew.example.com", "example.com", "nested.crew"},
		{"apex", "crew.example.com", "crew.example.com", "@"},
	} {
		t.Run(mode.name, func(t *testing.T) {
			fields := maps.Clone(fixtureConfig)
			fields["hostname"] = mode.host
			if mode.zone != "" {
				fields["dns_zone"] = mode.zone
			}
			m, outputs := requiredFixture(t, fixtureRun{config: publicConfig(t, fields), dropletID: fixtureDropletID})
			assertExports(t, outputs, mode.host)
			assertGraph(t, m, mode.host, mode.zone, mode.relative)
		})
	}
}

func assertExports(t *testing.T, got map[string]string, hostname string) {
	t.Helper()
	want := map[string]string{
		"public_ipv4": fixtureIPv4, "public_ipv6": fixtureIPv6, "hostname": hostname,
		"volume_id": fixtureVolumeID, "backup_endpoint": fixtureEndpoint, "backup_bucket": fixtureBucket,
	}
	if !maps.Equal(want, got) {
		t.Fatalf("exports = %v, want %v", got, want)
	}
}

func assertGraph(t *testing.T, m *fixtureMonitor, host, zone, relative string) {
	t.Helper()
	world := []string{"0.0.0.0/0", "::/0"}
	id, err := strconv.Atoi(fixtureDropletID)
	if err != nil {
		t.Fatal(err)
	}
	inbound := func(port string, addresses []string) map[string]any {
		return map[string]any{"protocol": "tcp", "portRange": port, "sourceAddresses": addresses}
	}
	expected := map[string]map[string]any{
		"digitalocean_ssh_key.operator":            {"name": "crew-fixture-operator", "publicKey": fixtureKey},
		"digitalocean_volume.data":                 {"name": "crew-fixture-data", "region": "nyc3", "size": 100, "initialFilesystemType": "ext4", "description": "Crew persistent data; exclusive attachment and explicit restore/cutover required"},
		"digitalocean_droplet.crew":                {"name": "crew-fixture", "region": "nyc3", "image": "123456789", "size": "s-4vcpu-8gb", "ipv6": true, "monitoring": true, "gracefulShutdown": true, "sshKeys": []string{fixtureFingerprint}},
		"digitalocean_volume_attachment.data":      {"volumeId": fixtureVolumeID, "dropletId": id},
		"digitalocean_reserved_ip.public":          {"region": "nyc3"},
		"digitalocean_reserved_ip_assignment.crew": {"ipAddress": fixtureIPv4, "dropletId": id},
		"digitalocean_firewall.crew": {"name": "crew-fixture-ingress", "dropletIds": []int{id},
			"inboundRules": []any{inbound("22", []string{"192.0.2.0/24", "2001:db8::/64"}), inbound("80", world), inbound("443", world)},
			"outboundRules": []any{
				map[string]any{"protocol": "tcp", "portRange": "1-65535", "destinationAddresses": world},
				map[string]any{"protocol": "udp", "portRange": "1-65535", "destinationAddresses": world},
				map[string]any{"protocol": "icmp", "destinationAddresses": world},
			}},
		"digitalocean_spaces_bucket.backups": {"name": "crew-fixture-backups", "region": "nyc3", "acl": "private", "forceDestroy": false, "versioning": map[string]any{"enabled": true}},
	}
	if zone != "" {
		expected["digitalocean_record.ipv4"] = map[string]any{"name": relative, "domain": zone, "type": "A", "ttl": 300, "value": fixtureIPv4}
		expected["digitalocean_record.ipv6"] = map[string]any{"name": relative, "domain": zone, "type": "AAAA", "ttl": 300, "value": fixtureIPv6}
	}
	dependencies := map[string]map[string][]string{
		"digitalocean_droplet.crew":                {"sshKeys": {"digitalocean_ssh_key.operator"}},
		"digitalocean_volume_attachment.data":      {"dropletId": {"digitalocean_droplet.crew"}, "volumeId": {"digitalocean_volume.data"}},
		"digitalocean_reserved_ip_assignment.crew": {"dropletId": {"digitalocean_droplet.crew"}, "ipAddress": {"digitalocean_reserved_ip.public"}},
		"digitalocean_firewall.crew":               {"dropletIds": {"digitalocean_droplet.crew"}},
		"digitalocean_record.ipv4":                 {"value": {"digitalocean_reserved_ip.public"}},
		"digitalocean_record.ipv6":                 {"value": {"digitalocean_droplet.crew"}},
	}
	if len(m.registrations) != len(expected) {
		t.Fatalf("registered %d resources, want %d: %v", len(m.registrations), len(expected), slices.Sorted(maps.Keys(m.registrations)))
	}
	for address, want := range expected {
		spec := resources[address]
		registered, ok := m.registrations[spec.key()]
		if !ok {
			t.Fatalf("missing %s", address)
		}
		rpc := registered.args.RegisterRPC
		if !registered.args.Custom || rpc.GetProtect() != spec.protect || !rpc.GetDeleteBeforeReplace() || !rpc.GetDeleteBeforeReplaceDefined() || rpc.GetProvider() != "" {
			t.Errorf("%s: unexpected registration options", address)
		}
		gotDeps := rpc.GetPropertyDependencies()
		var all []string
		for property, dependency := range dependencies[address] {
			var urns []string
			for _, target := range dependency {
				urns = append(urns, "urn:pulumi:fixture::"+project+"::"+resources[target].key())
			}
			if !slices.Equal(gotDeps[property].GetUrns(), urns) {
				t.Errorf("%s.%s dependencies = %v, want %v", address, property, gotDeps[property].GetUrns(), urns)
			}
			all = append(all, urns...)
		}
		for k, v := range gotDeps {
			if _, ok := dependencies[address][k]; !ok && len(v.GetUrns()) != 0 {
				t.Errorf("%s.%s unexpected dependency %v", address, k, v)
			}
		}
		if !slices.Equal(slices.Sorted(slices.Values(rpc.GetDependencies())), slices.Sorted(slices.Values(all))) {
			t.Errorf("%s: unexpected resource dependencies %v", address, rpc.GetDependencies())
		}
		got := registered.args.Inputs.Mappable()
		if address == "digitalocean_droplet.crew" {
			bootstrap, _ := got["userData"].(string)
			assertBootstrap(t, host, bootstrap, expectedVMPins(t))
			delete(got, "userData")
		}
		if encodeConfig(t, got) != encodeConfig(t, want) {
			t.Errorf("%s inputs = %v, want %v", address, got, want)
		}
	}
}

func bootstrapShape(t *testing.T, text string) map[string]any {
	t.Helper()
	if !strings.HasPrefix(text, "#cloud-config\n") {
		t.Fatalf("missing cloud-init header")
	}
	var got map[string]any
	if err := yaml.Unmarshal([]byte(text), &got); err != nil {
		t.Fatal(err)
	}
	files, ok := got["write_files"].([]any)
	if !ok || len(files) != 1 {
		t.Fatalf("unexpected cloud-init write_files: %v", got["write_files"])
	}
	file := files[0].(map[string]any)
	var content map[string]any
	if err := json.Unmarshal([]byte(file["content"].(string)), &content); err != nil {
		t.Fatal(err)
	}
	file["content"] = content
	return got
}

func expectedVMPins(t *testing.T) map[string]string {
	t.Helper()
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(readTestFile(t, "../../deploy/vm/pins.json"), &manifest); err != nil {
		t.Fatal(err)
	}
	var pins map[string]string
	if err := json.Unmarshal(manifest["systemPackages"], &pins); err != nil {
		t.Fatal(err)
	}
	return pins
}

func assertBootstrap(t *testing.T, hostname, text string, pins map[string]string) {
	t.Helper()
	packages := []any{"ca-certificates", "curl", "gnupg", "unzip", "jq"}
	for _, name := range slices.Sorted(maps.Keys(pins)) {
		packages = append(packages, []any{name, pins[name]})
	}
	want := map[string]any{
		"package_update": true, "packages": packages, "ssh_pwauth": false,
		"users": []any{map[string]any{"name": "crew-admin", "groups": []any{"sudo"}, "shell": "/bin/bash", "sudo": "ALL=(ALL) NOPASSWD:ALL", "lock_passwd": true, "ssh_authorized_keys": []any{fixtureKey}}},
		"write_files": []any{map[string]any{"path": "/etc/crew/bootstrap.json", "owner": "root:root", "permissions": "0644", "content": map[string]any{
			"hostname": hostname, "volume_device": "/dev/disk/by-id/scsi-0DO_Volume_crew-fixture-data",
		}}},
	}
	if got := bootstrapShape(t, text); !reflect.DeepEqual(got, want) {
		t.Fatalf("cloud-init = %#v, want %#v", got, want)
	}
}

func TestDropletID(t *testing.T) {
	config := publicConfig(t, fixtureConfig)
	for _, invalid := range []string{"bad", "0", "-1", "1.5", "9007199254740993", "9223372036854775808"} {
		t.Run(invalid, func(t *testing.T) {
			m, _, err := runFixture(t, fixtureRun{config: config, dropletID: invalid})
			if err == nil || !strings.Contains(err.Error(), "Droplet ID") {
				t.Fatalf("expected Droplet ID error, got %v", err)
			}
			for _, address := range []string{"digitalocean_volume_attachment.data", "digitalocean_reserved_ip_assignment.crew", "digitalocean_firewall.crew"} {
				if _, ok := m.registrations[resources[address].key()]; ok {
					t.Errorf("%s registered with invalid ID", address)
				}
			}
		})
	}
	t.Run("unknown preview", func(t *testing.T) {
		m, _ := requiredFixture(t, fixtureRun{config: config, dryRun: true})
		for address, property := range map[string]string{"digitalocean_volume_attachment.data": "dropletId", "digitalocean_reserved_ip_assignment.crew": "dropletId", "digitalocean_firewall.crew": "dropletIds"} {
			args := m.registrations[resources[address].key()].args
			raw, err := plugin.UnmarshalProperties(args.RegisterRPC.GetObject(), plugin.MarshalOptions{KeepUnknowns: true})
			if err != nil {
				t.Fatal(err)
			}
			input := raw[resource.PropertyKey(property)]
			if !input.ContainsUnknowns() || len(args.RegisterRPC.GetPropertyDependencies()[property].GetUrns()) != 1 {
				t.Errorf("%s.%s lost unknown or dependency: %v", address, property, input)
			}
		}
	})
}

func TestVMPinsIgnoreSiblingKeys(t *testing.T) {
	root := fixturePins(t, `{"systemPackages":{"git":"canonical"},"SystemPackages":{"git":"sibling"}}`)
	m, _ := requiredFixture(t, fixtureRun{config: publicConfig(t, fixtureConfig), root: root, dropletID: fixtureDropletID})
	text := m.registrations[resources["digitalocean_droplet.crew"].key()].args.Inputs["userData"].StringValue()
	assertBootstrap(t, "crew.example.com", text, map[string]string{"git": "canonical"})
}

func TestInvalidVMPins(t *testing.T) {
	for _, contents := range []string{"", "{", "{}", `{"systemPackages":null}`, `{"systemPackages":{"git":null}}`, `{"systemPackages":{"git":1}}`} {
		t.Run(contents, func(t *testing.T) {
			root := fixturePins(t, contents)
			assertNoRegistrations(t, fixtureRun{config: publicConfig(t, fixtureConfig), root: root}, "VM")
		})
	}
}

func fixturePins(t *testing.T, contents string) string {
	t.Helper()
	root := t.TempDir()
	projectRoot := filepath.Join(root, "infra", project)
	pinsDir := filepath.Join(root, "deploy", "vm")
	for _, dir := range []string{projectRoot, pinsDir} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	if contents != "" {
		if err := os.WriteFile(filepath.Join(pinsDir, "pins.json"), []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return projectRoot
}

func assertNoRegistrations(t *testing.T, f fixtureRun, diagnostic string) error {
	t.Helper()
	m, outputs, err := runFixture(t, f)
	if err == nil || !strings.Contains(err.Error(), diagnostic) || len(m.registrations) != 0 || len(outputs) != 0 {
		t.Fatalf("want %q and no registrations or exports, got %v, %d registrations and %d exports", diagnostic, err, len(m.registrations), len(outputs))
	}
	return err
}

func TestCredentialBoundary(t *testing.T) {
	for key, value := range sentinels {
		t.Setenv(key, value)
	}
	config := publicConfig(t, fixtureConfig)
	m, exports := requiredFixture(t, fixtureRun{config: config, dropletID: fixtureDropletID})
	for _, reg := range m.registrations {
		evidence := encodeConfig(t, reg.args.RegisterRPC.GetObject().AsMap()) + encodeConfig(t, reg.state.Mappable())
		assertNoCredential(t, evidence)
	}
	assertNoCredential(t, encodeConfig(t, exports))
	for _, key := range credentialKeys {
		for _, secret := range []bool{false, true} {
			options := fixtureRun{config: maps.Clone(config)}
			options.config[key] = sentinels["DIGITALOCEAN_TOKEN"]
			if secret {
				options.secretKeys = []string{key}
			}
			err := assertNoRegistrations(t, options, key)
			if strings.Contains(err.Error(), options.config[key]) {
				t.Fatal("credential leaked into config error")
			}
		}
	}
	assertNoRegistrations(t, fixtureRun{config: config, secretKeys: []string{installationKey}}, "must be public")
}

func assertNoCredential(t *testing.T, evidence string) {
	t.Helper()
	for _, s := range sentinels {
		if strings.Contains(evidence, s) {
			t.Error("provider credential reached Pulumi mock evidence")
		}
	}
	for _, field := range []string{`"token"`, `"spacesAccessId"`, `"spacesSecretKey"`} {
		if strings.Contains(evidence, field) {
			t.Errorf("provider credential field %s reached Pulumi mock evidence", field)
		}
	}
}
