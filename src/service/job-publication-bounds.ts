import { brokerResourcePolicy } from "./job-broker-launch-contract.ts";
import { brokerReadRemovalPolicy } from "./job-broker-read-removal-contract.ts";
import { pushReadbackPolicy } from "./job-publication-readback-contract.ts";

export const publicationBounds = Object.freeze({ maximumActors: brokerResourcePolicy.pids,
  originalEvidenceBytes: 24 * 1024, completionBytes: 64 * 1024, acknowledgmentBytes: 1024 * 1024,
  acknowledgmentHeadroomBytes: 72 * 1024,
  futureReconciliationBytes: 120 * 1024 + pushReadbackPolicy.maximumProbes * (80 * 1024 + brokerReadRemovalPolicy.physicalBytes) });

export function publicationPreparationFits(value: unknown) {
  return Buffer.byteLength(JSON.stringify(value)) + publicationBounds.acknowledgmentHeadroomBytes <= publicationBounds.acknowledgmentBytes;
}
