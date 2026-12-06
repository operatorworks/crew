import { brokerWorkerInput } from "./job-broker-worker-contract.ts";
import { maximumPushReadWorkerInputBytes, publicationReadWorkerInput } from "./job-push-read-worker-contract.ts";
import type { z } from "zod";
import { brokerWatchWorkerInput,brokerWatchPolicy } from "./job-watch-broker-contract.ts";

const maximumHeaderBytes = 40 * 1024 ** 2;
export class BrokerWireRefused extends Error {
  constructor() { super("broker_worker_input_unproven"); this.name = "BrokerWireRefused"; }
}
/** The native launcher consumes the gate line first. This reader sees one
 * bounded JSON header, then exactly the manifest's ordered blob bytes. */
export class BrokerWireReader {
  private readonly source: AsyncIterator<Uint8Array>;
  private pending: Buffer = Buffer.alloc(0);
  private ended = false;
  constructor(source: AsyncIterable<Uint8Array>) { this.source = source[Symbol.asyncIterator](); }
  private async available() {
    while (!this.pending.length && !this.ended) {
      const next = await this.source.next();
      if (next.done) this.ended = true;
      else this.pending = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
    }
    return this.pending.length;
  }
  async exact(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > maximumHeaderBytes) throw new BrokerWireRefused();
    const result = Buffer.alloc(bytes); let offset = 0;
    for await (const chunk of this.blob(bytes)) { chunk.copy(result, offset); offset += chunk.length; }
    return result;
  }
  async header() {
    return brokerWorkerInput.parse(await this.jsonHeader());
  }
  async jsonHeader(maximumBytes = maximumHeaderBytes): Promise<unknown> {
    if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 1 || maximumBytes > maximumHeaderBytes) throw new BrokerWireRefused();
    const prefix = (await this.exact(9)).toString("latin1");
    if (!/^[a-f0-9]{8}\n$/.test(prefix)) throw new BrokerWireRefused();
    const bytes = Number.parseInt(prefix.slice(0, 8), 16);
    if (!bytes || bytes > maximumBytes) throw new BrokerWireRefused();
    const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await this.exact(bytes));
    const value: unknown = JSON.parse(text); return value;
  }
  async *blob(bytes: number) {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 5 * 1024 ** 3) throw new BrokerWireRefused();
    let remaining = bytes;
    while (remaining) {
      if (!await this.available()) throw new BrokerWireRefused();
      const length = Math.min(remaining, this.pending.length), chunk = this.pending.subarray(0, length);
      this.pending = this.pending.subarray(length); remaining -= length; yield chunk;
    }
  }
  async end() { if (await this.available()) throw new BrokerWireRefused(); }
}

export async function* pushReadWorkerFrame(input: z.infer<typeof publicationReadWorkerInput>) {
  const parsed = publicationReadWorkerInput.parse(input), header = Buffer.from(JSON.stringify(parsed));
  if (!header.length || header.length > maximumPushReadWorkerInputBytes) throw new BrokerWireRefused();
  yield Buffer.from(header.length.toString(16).padStart(8, "0") + "\n"); yield header;
}
export async function* watchWorkerFrame(input:z.infer<typeof brokerWatchWorkerInput>){
  const header=Buffer.from(JSON.stringify(brokerWatchWorkerInput.parse(input)));
  if(!header.length || header.length>brokerWatchPolicy.inputBytes)throw new BrokerWireRefused();
  yield Buffer.from(header.length.toString(16).padStart(8,"0")+"\n");yield header;
}

export async function* brokerWorkerFrame(input: z.infer<typeof brokerWorkerInput>, blobs: AsyncIterable<Uint8Array>) {
  const parsed = brokerWorkerInput.parse(input), header = Buffer.from(JSON.stringify(parsed));
  if (!header.length || header.length > maximumHeaderBytes) throw new BrokerWireRefused();
  yield Buffer.from(header.length.toString(16).padStart(8, "0") + "\n"); yield header;
  let bytes = 0;
  const expected = parsed.kind === "candidate_commit" ? parsed.manifest.bytes : 0;
  for await (const chunk of blobs) {
    bytes += chunk.byteLength; if (bytes > expected) throw new BrokerWireRefused(); yield chunk;
  }
  if (bytes !== expected) throw new BrokerWireRefused();
}
