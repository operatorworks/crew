export const checkoutModelCalls = 15;
export const checkoutSqlPhysicalReceipts = 14;

export const checkoutMetadataRecoveryWaitMs = 120000;
export const checkoutMetadataRecoverySteps = [
  { nativeCallId: "checkout-owned-draft", calls: 12 },
  { nativeCallId: "checkout-owned-reply", calls: 14 },
];
// Existing runtime/linked journeys plus each added write's bounded recovery.
export const checkoutRelayFinishTimeoutMs = 300000 + checkoutMetadataRecoverySteps.length * checkoutMetadataRecoveryWaitMs;
