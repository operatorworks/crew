export const checkoutModelCalls = 15;
export const checkoutSqlPhysicalReceipts = 14;

export const checkoutMetadataRecoveryWaitMs = 120000;
export const checkoutMetadataRecoverySteps = [
  { nativeCallId: "checkout-owned-draft", calls: 12 },
  { nativeCallId: "checkout-owned-reply", calls: 14 },
];
// Existing runtime/linked journeys plus each added write's bounded recovery.
export const checkoutRelayFinishTimeoutMs = 300000 + checkoutMetadataRecoverySteps.length * checkoutMetadataRecoveryWaitMs;
export const checkoutRelayBootstrapTimeoutMs = 90000;
// The supervisor starts waiting before start/resume/finish. It must retain the
// runtime for all three declared child windows and their handoff cleanup.
export const checkoutRelaySupervisorTimeoutMs = 2*checkoutRelayBootstrapTimeoutMs+checkoutRelayFinishTimeoutMs+30000;
