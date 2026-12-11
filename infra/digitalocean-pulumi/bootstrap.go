package main

import (
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"slices"

	"gopkg.in/yaml.v3"
)

type bootstrapUser struct {
	Name              string   `yaml:"name"`
	Groups            []string `yaml:"groups"`
	Shell             string   `yaml:"shell"`
	Sudo              string   `yaml:"sudo"`
	LockPasswd        bool     `yaml:"lock_passwd"`
	SSHAuthorizedKeys []string `yaml:"ssh_authorized_keys"`
}

type bootstrapFile struct {
	Path        string `yaml:"path"`
	Owner       string `yaml:"owner"`
	Permissions string `yaml:"permissions"`
	Content     string `yaml:"content"`
}

type cloudConfig struct {
	PackageUpdate bool            `yaml:"package_update"`
	Packages      []any           `yaml:"packages"`
	Users         []bootstrapUser `yaml:"users"`
	SSHPwAuth     bool            `yaml:"ssh_pwauth"`
	WriteFiles    []bootstrapFile `yaml:"write_files"`
}

func renderBootstrap(root string, s settings) (string, error) {
	raw, err := os.ReadFile(filepath.Join(root, "../../deploy/vm/pins.json"))
	if err != nil {
		return "", fmt.Errorf("read VM pins: %w", err)
	}
	var manifest map[string]json.RawMessage
	if err := json.Unmarshal(raw, &manifest); err != nil {
		return "", fmt.Errorf("VM pins must contain a systemPackages object of string versions")
	}
	var pins map[string]*string
	if err := json.Unmarshal(manifest["systemPackages"], &pins); err != nil || pins == nil {
		return "", fmt.Errorf("VM pins must contain a systemPackages object of string versions")
	}
	packages := []any{"ca-certificates", "curl", "gnupg", "unzip", "jq"}
	for _, name := range slices.Sorted(maps.Keys(pins)) {
		version := pins[name]
		if version == nil {
			return "", fmt.Errorf("VM systemPackages versions must be strings")
		}
		packages = append(packages, []string{name, *version})
	}
	content, err := json.Marshal(map[string]string{
		"hostname":      s.Hostname,
		"volume_device": "/dev/disk/by-id/scsi-0DO_Volume_" + s.volumeName(),
	})
	if err != nil {
		return "", err
	}
	data, err := yaml.Marshal(cloudConfig{
		PackageUpdate: true,
		Packages:      packages,
		Users: []bootstrapUser{{
			Name: "crew-admin", Groups: []string{"sudo"}, Shell: "/bin/bash",
			Sudo: "ALL=(ALL) NOPASSWD:ALL", LockPasswd: true, SSHAuthorizedKeys: []string{s.SSHKey},
		}},
		WriteFiles: []bootstrapFile{{
			Path: "/etc/crew/bootstrap.json", Owner: "root:root", Permissions: "0644", Content: string(content),
		}},
	})
	if err != nil {
		return "", err
	}
	return "#cloud-config\n" + string(data), nil
}
