import {createCipheriv, createDecipheriv, randomBytes} from "node:crypto";

export type ProviderBinding = {
  ownerId: string;
  provider: string;
  slotId: string;
  revision: number;
};

type Envelope = {version: number; nonce: Buffer; ciphertext: Buffer; tag: Buffer};

function authenticatedData(binding: ProviderBinding, version: number) {
  const values = ["crew.provider-secret.v1", binding.ownerId, binding.provider, binding.slotId,
    String(binding.revision), String(version)];
  return Buffer.concat(values.flatMap(value => {
    const bytes = Buffer.from(value, "utf8");
    const size = Buffer.alloc(4);
    size.writeUInt32BE(bytes.length);
    return [size, bytes];
  }));
}

export function sealProviderSecret(binding: ProviderBinding, secret: Buffer, key: Buffer, version: number): Envelope {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce, {authTagLength: 16});
  cipher.setAAD(authenticatedData(binding, version));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return {version, nonce, ciphertext, tag: cipher.getAuthTag()};
}

export function openProviderSecret(binding: ProviderBinding, envelope: Envelope, keys: ReadonlyMap<number, Buffer>) {
  const key = keys.get(envelope.version);
  if (!key) throw new Error("provider_secret_unavailable");
  try {
    const cipher = createDecipheriv("aes-256-gcm", key, envelope.nonce, {authTagLength: 16});
    cipher.setAAD(authenticatedData(binding, envelope.version));
    cipher.setAuthTag(envelope.tag);
    const pending = cipher.update(envelope.ciphertext);
    try {
      cipher.final();
      return pending;
    } catch {
      pending.fill(0);
      throw new Error();
    }
  } catch {
    throw new Error("provider_secret_unavailable");
  }
}
