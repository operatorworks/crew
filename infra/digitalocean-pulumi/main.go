package main

import (
	"fmt"
	"math/big"
	"strings"

	digitalocean "github.com/pulumi/pulumi-digitalocean/sdk/v4/go/digitalocean"
	"github.com/pulumi/pulumi/sdk/v3/go/pulumi"
)

func main() {
	pulumi.Run(run)
}

func run(ctx *pulumi.Context) error {
	s, err := loadSettings(ctx)
	if err != nil {
		return err
	}
	return deploy(ctx, s)
}

func (s settings) volumeName() string { return s.Name + "-data" }

func deploy(ctx *pulumi.Context, s settings) error {
	bootstrap, err := renderBootstrap(ctx.RootDirectory(), s)
	if err != nil {
		return err
	}

	replace := pulumi.DeleteBeforeReplace(true)
	protect := pulumi.Protect(true)
	key, err := digitalocean.NewSshKey(ctx, "operator", &digitalocean.SshKeyArgs{
		Name: pulumi.String(s.Name + "-operator"), PublicKey: pulumi.String(s.SSHKey),
	}, replace)
	if err != nil {
		return err
	}

	volume, err := digitalocean.NewVolume(ctx, "data", &digitalocean.VolumeArgs{
		Name: pulumi.String(s.volumeName()), Region: pulumi.String(s.Region), Size: pulumi.Int(s.VolumeGiB),
		InitialFilesystemType: pulumi.String("ext4"),
		Description:           pulumi.String("Crew persistent data; exclusive attachment and explicit restore/cutover required"),
	}, protect, replace)
	if err != nil {
		return err
	}

	droplet, err := digitalocean.NewDroplet(ctx, "crew", &digitalocean.DropletArgs{
		Name: pulumi.String(s.Name), Region: pulumi.String(s.Region), Image: pulumi.String(s.Image),
		Size: pulumi.String(s.Size), Ipv6: pulumi.Bool(true), Monitoring: pulumi.Bool(true),
		GracefulShutdown: pulumi.Bool(true), SshKeys: pulumi.StringArray{key.Fingerprint},
		UserData: pulumi.String(bootstrap),
	}, protect, replace)
	if err != nil {
		return err
	}
	dropletID := droplet.ID().ApplyT(dropletNumber).(pulumi.IntOutput)
	if _, err := digitalocean.NewVolumeAttachment(ctx, "data", &digitalocean.VolumeAttachmentArgs{
		VolumeId: volume.ID().ToStringOutput(), DropletId: dropletID,
	}, replace); err != nil {
		return err
	}

	ip, err := digitalocean.NewReservedIp(ctx, "public", &digitalocean.ReservedIpArgs{
		Region: pulumi.String(s.Region),
	}, replace)
	if err != nil {
		return err
	}
	if _, err := digitalocean.NewReservedIpAssignment(ctx, "crew", &digitalocean.ReservedIpAssignmentArgs{
		IpAddress: ip.IpAddress, DropletId: dropletID,
	}, replace); err != nil {
		return err
	}

	if _, err := digitalocean.NewFirewall(ctx, "crew", firewall(s, dropletID), replace); err != nil {
		return err
	}

	bucket, err := digitalocean.NewSpacesBucket(ctx, "backups", &digitalocean.SpacesBucketArgs{
		Name: pulumi.String(s.BackupBucket), Region: pulumi.String(s.SpacesRegion), Acl: pulumi.String("private"),
		ForceDestroy: pulumi.Bool(false), Versioning: &digitalocean.SpacesBucketVersioningArgs{Enabled: pulumi.Bool(true)},
	}, protect, replace)
	if err != nil {
		return err
	}

	if s.DNSZone != "" {
		name := "@"
		if s.Hostname != s.DNSZone {
			name = strings.TrimSuffix(s.Hostname, "."+s.DNSZone)
		}
		for _, record := range []struct {
			logical, kind string
			address       pulumi.StringInput
		}{
			{"ipv4", "A", ip.IpAddress},
			{"ipv6", "AAAA", droplet.Ipv6Address},
		} {
			if _, err := digitalocean.NewDnsRecord(ctx, record.logical, &digitalocean.DnsRecordArgs{
				Domain: pulumi.String(s.DNSZone), Name: pulumi.String(name), Type: pulumi.String(record.kind),
				Ttl: pulumi.Int(300), Value: record.address,
			}, replace); err != nil {
				return err
			}
		}
	}

	ctx.Export("public_ipv4", ip.IpAddress)
	ctx.Export("public_ipv6", droplet.Ipv6Address)
	ctx.Export("hostname", pulumi.String(s.Hostname))
	ctx.Export("volume_id", volume.ID())
	ctx.Export("backup_endpoint", bucket.Endpoint)
	ctx.Export("backup_bucket", bucket.Name)
	return nil
}

func dropletNumber(id pulumi.ID) (int, error) {
	if digits.MatchString(string(id)) {
		value, _ := new(big.Int).SetString(string(id), 10)
		if n, ok := propertyInt(value); ok && n > 0 {
			return n, nil
		}
	}
	return 0, fmt.Errorf("Droplet ID must be a positive integer exactly representable by Go and Pulumi")
}

func firewall(s settings, id pulumi.IntInput) *digitalocean.FirewallArgs {
	world := pulumi.StringArray{pulumi.String("0.0.0.0/0"), pulumi.String("::/0")}
	return &digitalocean.FirewallArgs{
		Name: pulumi.String(s.Name + "-ingress"), DropletIds: pulumi.IntArray{id},
		InboundRules: digitalocean.FirewallInboundRuleArray{
			&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("22"), SourceAddresses: pulumi.ToStringArray(s.OperatorCIDRs)},
			&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("80"), SourceAddresses: world},
			&digitalocean.FirewallInboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("443"), SourceAddresses: world},
		},
		OutboundRules: digitalocean.FirewallOutboundRuleArray{
			&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("tcp"), PortRange: pulumi.String("1-65535"), DestinationAddresses: world},
			&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("udp"), PortRange: pulumi.String("1-65535"), DestinationAddresses: world},
			&digitalocean.FirewallOutboundRuleArgs{Protocol: pulumi.String("icmp"), DestinationAddresses: world},
		},
	}
}
