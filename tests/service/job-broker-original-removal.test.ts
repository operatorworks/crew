import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { canonicalDigest } from "../../src/service/canonical-json.ts";
import { brokerOriginalRemovalPlan, brokerOriginalRemovalCertificate } from "../../src/service/job-broker-original-removal-contract.ts";
import { brokerReadRemovalPlan, brokerReadRemovalPolicy } from "../../src/service/job-broker-read-removal-contract.ts";
import { pushReadPermissionTarget } from "../../src/service/job-publication-readback-contract.ts";
import { syntheticPushReadback } from "./job-push-readback-fixture.ts";
import { brokerWatchRemovalPlan,brokerWatchRemovalCertificate } from "../../src/service/job-watch-removal-contract.ts";

const signed = <T extends object>(value: T) => ({ ...value, evidenceDigest: canonicalDigest(value) });
function fixture() {
  // Controlled boundary metadata, including maximum escaping/process count;
  // these tests do not qualify filesystem removal or SQL authorization.
  const f = syntheticPushReadback({ maximal: true, leaseRoot: "/" + "\u0001".repeat(4095) });
  const resources = (read: boolean) => {
    const handle = read ? f.read.handle : f.original.handle, death = read ? f.read.death : f.original.death;
    return { lease: f.lease, handle, death, pins: {
      root: { device: f.lease.device, inode: f.lease.rootInode }, work: { device: f.lease.device, inode: handle.views.workInode },
      parents: { home: { device: f.lease.device, inode: "11" }, tmp: { device: f.lease.device, inode: "12" }, output: { device: f.lease.device, inode: "13" } },
      children: { home: { device: f.lease.device, inode: handle.views.homeInode }, tmp: { device: f.lease.device, inode: handle.views.tmpInode }, output: { device: f.lease.device, inode: handle.views.outputInode } },
      cgroupRoot: { device: "1", inode: "14" },
    } };
  };
  const authority = { kind: "acknowledged", completionDigest: "1".repeat(64), acknowledgmentDigest: "2".repeat(64) };
  const body = { version: 1, target: f.original.target, terminalDigest: "3".repeat(64), authority, ...resources(false) };
  return { f, body, resources, plan: brokerOriginalRemovalPlan.parse(signed(body)) };
}

test("private original plans bind the exact target, quota views and bounded whole-scope death", () => {
  const { body, plan } = fixture();
  const { evidenceDigest: _deathDigest, ...death } = body.death;
  assert.ok(Buffer.byteLength(JSON.stringify(plan)) <= brokerReadRemovalPolicy.planBytes);
  for (const invalid of [
    { ...body, target: { ...body.target, attemptId: randomUUID() } },
    { ...body, target: { ...body.target, jobId: randomUUID() } },
    { ...body, target: { ...body.target, backend: "runtime" } },
    { ...body, lease: { ...body.lease, root: body.lease.root + "x" } },
    { ...body, pins: { ...body.pins, children: { ...body.pins.children, output: { ...body.pins.children.output, inode: "999" } } } },
    { ...body, handle: { ...body.handle, views: { ...body.handle.views, hardBytes: body.handle.views.hardBytes - 1 } } },
    { ...body, death: signed({ ...death, observedProcesses: [body.handle.supervisor] }) },
    { ...body, paths: ["/caller-selected/path"] },
  ]) assert.equal(brokerOriginalRemovalPlan.safeParse(signed(invalid)).success, false);
});

test("original cleanup metadata requires a full acknowledgment and complete named absence", () => {
  const { body, plan } = fixture();
  for (const authority of [{ kind: "nonselected" }, { kind: "acknowledged", completionDigest: body.authority.completionDigest }])
    assert.equal(brokerOriginalRemovalPlan.safeParse(signed({ ...body, authority })).success, false);
  const value = { version: 1, plan, absent: { scope: true, home: true, tmp: true, output: true } };
  assert.ok(brokerOriginalRemovalCertificate.safeParse(signed(value)).success);
  assert.equal(brokerOriginalRemovalCertificate.safeParse(signed({ ...value, absent: { ...value.absent, output: false } })).success, false);
  assert.equal(brokerOriginalRemovalCertificate.safeParse(signed({ ...value, absent: { home: true, tmp: true, output: true } })).success, false);
  assert.equal(brokerOriginalRemovalCertificate.safeParse({ ...signed(value), evidenceDigest: "0".repeat(64) }).success, false);
});

test("watch removal binds an actual read scope and quota pins without a coding generation",()=>{
  const {f,resources}=fixture(),body={version:1,target:{ownerId:f.original.target.ownerId,jobId:f.lease.jobId,watchId:randomUUID(),readId:f.read.handle.attemptId,
    sequence:1,requestDigest:"1".repeat(64),registrationDigest:"2".repeat(64)},terminalDigest:"3".repeat(64),
    authority:{inspectionDigest:"4".repeat(64),acknowledgmentDigest:"5".repeat(64),claimDigest:"6".repeat(64)},...resources(true)};
  const plan=brokerWatchRemovalPlan.parse(signed(body));
  for(const invalid of [
    {...body,target:{...body.target,generation:1}},
    {...body,target:{...body.target,readId:randomUUID()}},
    {...body,target:{...body.target,jobId:randomUUID()}},
    {...body,handle:{...body.handle,views:{...body.handle.views,mode:"mutation"}}},
    {...body,lease:{...body.lease,root:body.lease.root+"other"}},
    {...body,pins:{...body.pins,children:{...body.pins.children,tmp:{...body.pins.children.tmp,inode:"999"}}}},
    {...body,authority:{acknowledgmentDigest:body.authority.acknowledgmentDigest,claimDigest:body.authority.claimDigest}},
  ])assert.equal(brokerWatchRemovalPlan.safeParse(signed(invalid)).success,false);
  const certificate={version:1,plan,absent:{scope:true,home:true,tmp:true,output:true}};
  assert.ok(brokerWatchRemovalCertificate.safeParse(signed(certificate)).success);
  assert.equal(brokerWatchRemovalCertificate.safeParse(signed({...certificate,absent:{...certificate.absent,scope:false}})).success,false);
});

test("shared resource validation preserves the serialized reader plan v1 and its digest", () => {
  const { f, resources } = fixture();
  const value = signed({ version: 1, target: pushReadPermissionTarget(f.permission), terminalDigest: "4".repeat(64),
    authority: { kind: "nonselected" }, ...resources(true) });
  const parsed = brokerReadRemovalPlan.parse(value);
  assert.equal(JSON.stringify(parsed), JSON.stringify(value));
  assert.equal(parsed.evidenceDigest, value.evidenceDigest);
  assert.equal(brokerOriginalRemovalPlan.safeParse(value).success, false);
});
