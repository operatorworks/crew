package main

import (
	"crypto/sha256"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/hashicorp/hcl/v2"
	"github.com/hashicorp/hcl/v2/ext/typeexpr"
	"github.com/hashicorp/hcl/v2/hclsyntax"
	"github.com/zclconf/go-cty/cty"
	"golang.org/x/mod/modfile"
	"gopkg.in/yaml.v3"
)

// Review the declaration mapping and rerun the Terraform fixture comparison
// before updating a digest. The digests also cover locals and expressions.
var terraformDigests = map[string]string{
	"versions.tf":  "7a8b470f9e1948765483b40e64a50851648c17c1b91045121bbc5168b40a785e",
	"variables.tf": "adbf0851a5f0c977b49eb938f655a759cda87ee91859f333e08b691523f87c29",
	"main.tf":      "59edc0057651ef6d98291b9fb39a39e1a43d7f442d28960683eafc870c932e2e",
	"outputs.tf":   "255b9de6e72b1503c2985411509aea3043c153b0f055d6ff81e7ee36092cb6fd",
}

func parseTerraform(name string, source []byte) (*hclsyntax.Body, string, error) {
	file, diags := hclsyntax.ParseConfig(source, name, hcl.InitialPos)
	if diags.HasErrors() {
		return nil, "", diags
	}
	tokens, diags := hclsyntax.LexConfig(source, name, hcl.InitialPos)
	if diags.HasErrors() {
		return nil, "", diags
	}
	digest := sha256.New()
	for _, token := range tokens {
		switch token.Type {
		case hclsyntax.TokenComment, hclsyntax.TokenNewline, hclsyntax.TokenEOF:
			continue
		}
		fmt.Fprintf(digest, "%d:%d:", token.Type, len(token.Bytes))
		digest.Write(token.Bytes)
	}
	return file.Body.(*hclsyntax.Body), fmt.Sprintf("%x", digest.Sum(nil)), nil
}

func TestTerraformNormalizer(t *testing.T) {
	const source = `variable "name" {
  validation {
    condition = length(var.name) >= 3
    error_message = "three  characters"
  }
}
resource "digitalocean_volume" "data" {
  size = 100
}
output "name" {
  value = var.name
}
`
	digest := func(source string) string {
		t.Helper()
		_, got, err := parseTerraform("fixture.tf", []byte(source))
		if err != nil {
			t.Fatal(err)
		}
		return got
	}
	base := digest(source)
	if digest("# comment\n"+strings.ReplaceAll(source, " = ", "   =   ")) != base {
		t.Error("comments or whitespace changed the digest")
	}
	for _, change := range [][2]string{{">= 3", ">= 4"}, {"100", "101"}, {"value = var.name", "value = upper(var.name)"}, {"three  characters", "three characters"}} {
		if digest(strings.Replace(source, change[0], change[1], 1)) == base {
			t.Errorf("edit to %q did not change the digest", change[0])
		}
	}
}

func TestTerraformContract(t *testing.T) {
	var manifest struct{ Name string }
	if err := yaml.Unmarshal(readTestFile(t, "Pulumi.yaml"), &manifest); err != nil {
		t.Fatal(err)
	}
	if manifest.Name != project {
		t.Errorf("Pulumi.yaml project = %q, want %q", manifest.Name, project)
	}
	entries, err := os.ReadDir("../digitalocean")
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || strings.HasPrefix(name, ".") || strings.HasPrefix(name, "#") {
			continue
		}
		if strings.HasSuffix(name, ".tf") || strings.HasSuffix(name, ".tf.json") {
			if _, reviewed := terraformDigests[name]; !reviewed {
				t.Errorf("unreviewed Terraform source file %s", name)
			}
		}
	}
	for name, expected := range terraformDigests {
		body, digest, err := parseTerraform(name, readTestFile(t, filepath.Join("../digitalocean", name)))
		if err != nil {
			t.Fatal(err)
		}
		if digest != expected {
			t.Errorf("Terraform source drift in %s: digest %s, expected %s (review fixture parity before updating)", name, digest, expected)
		}
		// A digest alone cannot authorize another loadable Terraform file.
		// Every reviewed file needs a declaration check and fixture staging.
		switch name {
		case "versions.tf":
			checkProviderPair(t, body)
		case "variables.tf":
			checkVariableContract(t, body)
		case "main.tf":
			checkResourceContract(t, body)
		case "outputs.tf":
			checkOutputContract(t, body)
		default:
			t.Errorf("Terraform source %s has no declaration or fixture coverage", name)
		}
	}
}

func readTestFile(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func checkProviderPair(t *testing.T, body *hclsyntax.Body) {
	t.Helper()
	terraform := declarations(t, body, "terraform")[""]
	providers := declarations(t, terraform, "required_providers")[""]
	provider := value(t, providers, "digitalocean", cty.NilVal)
	if provider.GetAttr("version").AsString() != "= 2.109.0" ||
		provider.GetAttr("source").AsString() != "digitalocean/digitalocean" ||
		value(t, terraform, "required_version", cty.NilVal).AsString() != "= 1.17.3" {
		t.Error("reviewed provider pairing changed; confirm the upstream gitlink and requalify")
	}
	const module, version = "github.com/pulumi/pulumi-digitalocean/sdk/v4", "v4.86.0"
	mod, err := modfile.Parse("go.mod", readTestFile(t, "go.mod"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.ContainsFunc(mod.Require, func(req *modfile.Require) bool {
		return req.Mod.Path == module && req.Mod.Version == version
	}) {
		t.Errorf("go.mod must require the reviewed provider module %s %s", module, version)
	}
	for _, replace := range mod.Replace {
		if replace.Old.Path == module && (replace.Old.Version == "" || replace.Old.Version == version) {
			t.Errorf("go.mod replaces the reviewed provider module %s", module)
		}
	}
}

func checkVariableContract(t *testing.T, body *hclsyntax.Body) {
	t.Helper()
	// Each spec drives the entry point checked by TestConfigDefaults,
	// TestConfigOverrides and TestConfigRejectsBeforeRegistration.
	variables := declarations(t, body, "variable")
	readme := string(readTestFile(t, "README.md"))
	for _, spec := range inputs {
		source, ok := variables[spec.key]
		if !ok {
			t.Errorf("missing Terraform variable %s", spec.key)
			continue
		}
		delete(variables, spec.key)
		kind := source.Attributes["type"]
		if kind == nil {
			t.Errorf("%s missing type", spec.key)
			continue
		}
		sourceType, diags := typeexpr.TypeConstraint(kind.Expr)
		if diags.HasErrors() {
			t.Fatal(diags)
		}
		if !sourceType.Equals(spec.kind) {
			t.Errorf("%s source type %s differs from Go kind %s", spec.key, sourceType.FriendlyName(), spec.kind.FriendlyName())
		}
		fallback := cty.NilVal
		if spec.fallback != "" {
			str, ok := primitiveString([]byte(spec.fallback))
			if spec.fallback == "null" {
				fallback = cty.NullVal(cty.DynamicPseudoType)
			} else if spec.kind.Equals(cty.Number) && ok {
				fallback = cty.MustParseNumberVal(str)
			} else if ok {
				fallback = cty.StringVal(str)
			} else {
				t.Fatalf("%s: invalid Go fallback", spec.key)
			}
		}
		if got := value(t, source, "default", cty.NilVal); !got.RawEquals(fallback) {
			t.Errorf("%s: default %s differs from Go fallback %s", spec.key, got.GoString(), fallback.GoString())
		}
		// Terraform variables all default to nullable. Their validations reject
		// supplied null except for dns_zone.
		if !value(t, source, "nullable", cty.True).RawEquals(cty.True) || !value(t, source, "sensitive", cty.False).RawEquals(cty.False) {
			t.Errorf("%s: source nullability or sensitivity changed", spec.key)
		}
		validation := declarations(t, source, "validation")
		if len(validation) != 1 || !value(t, validation[""], "error_message", cty.NilVal).RawEquals(cty.StringVal(spec.message)) {
			t.Errorf("%s: validation inventory or message changed", spec.key)
		}
		description := value(t, source, "description", cty.NilVal).AsString()
		found := false
		for line := range strings.SplitSeq(readme, "\n") {
			if strings.HasPrefix(line, "| `"+spec.key+"` | ") && strings.HasSuffix(line, " | "+description+" |") {
				found = true
			}
		}
		if !found {
			t.Errorf("%s: README description differs from Terraform", spec.key)
		}
	}
	if len(variables) != 0 {
		t.Errorf("unmapped Terraform variables: %v", variables)
	}
}

func checkResourceContract(t *testing.T, body *hclsyntax.Body) {
	t.Helper()
	// resources maps each Terraform address to the registration checked by
	// TestResourceGraph, which also requires explicit delete-before-replace.
	declarationsByAddress := declarations(t, body, "resource")
	for address, spec := range resources {
		source, ok := declarationsByAddress[address]
		if !ok {
			t.Errorf("%s missing from Terraform", address)
			continue
		}
		delete(declarationsByAddress, address)
		lifecycle := declarations(t, source, "lifecycle")[""]
		if !value(t, lifecycle, "prevent_destroy", cty.False).RawEquals(cty.BoolVal(spec.protect)) ||
			!value(t, lifecycle, "create_before_destroy", cty.False).RawEquals(cty.False) {
			t.Errorf("%s: source lifecycle differs from the Go fixture", address)
		}
	}
	if len(declarationsByAddress) != 0 {
		t.Errorf("unmapped Terraform resources: %v", declarationsByAddress)
	}
}

func checkOutputContract(t *testing.T, body *hclsyntax.Body) {
	t.Helper()
	outputs := declarations(t, body, "output")
	_, exports := requiredFixture(t, fixtureRun{config: publicConfig(t, fixtureConfig), dropletID: fixtureDropletID})
	assertExports(t, exports, fixtureConfig["hostname"].(string))
	if len(outputs) != len(exports) {
		t.Fatalf("Terraform outputs and Pulumi exports differ in count")
	}
	for name := range maps.Keys(exports) {
		output, ok := outputs[name]
		if !ok || !value(t, output, "sensitive", cty.False).RawEquals(cty.False) {
			t.Errorf("%s: missing or sensitive Terraform output", name)
		}
	}
}

func declarations(t *testing.T, body *hclsyntax.Body, kind string) map[string]*hclsyntax.Body {
	t.Helper()
	found := map[string]*hclsyntax.Body{}
	for _, block := range body.Blocks {
		if block.Type == kind {
			name := strings.Join(block.Labels, ".")
			if _, ok := found[name]; ok {
				t.Fatalf("multiple %s declarations for %q", kind, name)
			}
			found[name] = block.Body
		}
	}
	return found
}

func value(t *testing.T, body *hclsyntax.Body, key string, fallback cty.Value) cty.Value {
	t.Helper()
	if body != nil {
		if attr := body.Attributes[key]; attr != nil {
			v, diags := attr.Expr.Value(nil)
			if diags.HasErrors() {
				t.Fatal(diags)
			}
			return v
		}
	}
	return fallback
}
