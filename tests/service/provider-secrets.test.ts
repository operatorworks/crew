import assert from "node:assert/strict";
import test from "node:test";
import {randomBytes,randomUUID} from "node:crypto";
import {openProviderSecret,sealProviderSecret} from "../../src/service/provider-secrets.ts";

test("credential envelopes authenticate their owner, provider, slot, revision and key version", () => {
  const key = randomBytes(32), keys = new Map([[1,key],[2,key]]);
  const binding = {ownerId:"owner",provider:"anthropic",slotId:randomUUID(),revision:1};
  const secret = randomBytes(64);
  const sealed = sealProviderSecret(binding,secret,key,1);
  assert.deepEqual(openProviderSecret(binding,sealed,keys),secret);
  assert.notDeepEqual(sealed.nonce,sealProviderSecret(binding,secret,key,1).nonce);
  for (const change of [{ownerId:"other"},{provider:"openai"},{slotId:randomUUID()},{revision:2}])
    assert.throws(() => openProviderSecret({...binding,...change},sealed,keys),/provider_secret_unavailable/);
  for (const change of [{version:2},{nonce:randomBytes(12)},{ciphertext:randomBytes(64)},{tag:randomBytes(16)}])
    assert.throws(() => openProviderSecret(binding,{...sealed,...change},keys),/provider_secret_unavailable/);
  assert.throws(() => openProviderSecret(binding,sealed,new Map([[1,randomBytes(32)]])),/provider_secret_unavailable/);
});
