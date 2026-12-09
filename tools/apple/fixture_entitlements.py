#!/usr/bin/env python3
"""Prepare public Mac fixture entitlements for ad hoc signing without a profile."""
import argparse
from pathlib import Path
import plistlib

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('source', type=Path)
parser.add_argument('destination', type=Path)
args = parser.parse_args()
if args.source.resolve() == args.destination.resolve():
    parser.error('Keep the original profile entitlements in a separate file')
value = plistlib.loads(args.source.read_bytes())
if value.get('com.apple.developer.aps-environment') not in ('development', 'production', '$(CREW_APNS_ENVIRONMENT)'):
    parser.error('Expected the generated APNs entitlement')
del value['com.apple.developer.aps-environment']
args.destination.write_bytes(plistlib.dumps(value, sort_keys=True))
