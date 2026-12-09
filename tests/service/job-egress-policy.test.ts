import assert from 'node:assert/strict';
import {test} from 'node:test';
import {addressAllowed} from '../../src/service/webhook-target.ts';
import {choose,httpTarget,connectTarget,sameAddress} from '../../src/service/job-egress-policy.ts';
const strict={allowInsecure:false};
const denied=['0.0.0.0','127.0.0.1','10.0.0.1','172.16.0.1','192.168.0.1','100.64.0.1','169.254.169.254','169.254.170.2','100.100.100.200','168.63.129.16','::','::1','fe80::1','fc00::1','fd00:ec2::254','fd20:ce::254','::ffff:7f00:1','::ffff:a9fe:a9fe','64:ff9b::a9fe:a9fe','64:ff9b:1::a00:1','2002:a00:1::1','2001::1','2001:db8::1'];
test('literal and transition addresses are rejected before connection',()=>{
 for(const address of denied){assert.equal(addressAllowed(address,strict),false,address);const host=address.includes(':')?`[${address}]`:address;assert.throws(()=>connectTarget(host+':443'));assert.throws(()=>httpTarget('http://'+host+'/'));}
 for(const raw of ['127.1:443','2130706433:443','0x7f000001:443','user@download.docker.com:443','download.docker.com:80','download.docker.com:443/x','download.docker.com:443?x'])assert.throws(()=>connectTarget(raw));
});
test('mixed A/AAAA or explicit global control-plane address refuses all answers',async()=>{
 for(const bad of denied){await assert.rejects(choose(connectTarget('mixed.crew-probe.invalid:443'),async()=>[{address:'1.1.1.1',family:4},{address:bad,family:bad.includes(':')?6:4}]));}
 await assert.rejects(choose(connectTarget('control.crew-probe.invalid:443'),async()=>[{address:'8.8.8.8',family:4}],['8.8.8.8']));
 await assert.rejects(choose(connectTarget('control6.crew-probe.invalid:443'),async()=>[{address:'2606:4700:4700::1111',family:6}],['2606:4700:4700:0:0:0:0:1111']));
});
test('a resolved numeric pin does not change when DNS rebinds; next request fails',async()=>{
 let calls=0;
 const lookup=async()=>++calls===1?[{address:'1.1.1.1',family:4 as const}]:[{address:'127.0.0.1',family:4 as const}];
 const target=connectTarget('rebind.crew-probe.invalid:443');
 const pin=await choose(target,lookup);assert.equal(pin.address,'1.1.1.1');assert.equal(calls,1);
 await assert.rejects(choose(target,lookup));assert.equal(calls,2);assert.equal(pin.address,'1.1.1.1');
 assert.equal(sameAddress('2606:4700::1111','2606:4700:0:0:0:0:0:1111'),true);
});
test('a redirect is a new independently checked target, never an authority grant',async()=>{
 const first=httpTarget('http://download.docker.com/linux/');assert.equal((await choose(first,async()=>[{address:'1.1.1.1',family:4}])).address,'1.1.1.1');
 assert.throws(()=>httpTarget(new URL('http://169.254.169.254/latest/',first).href));
 await assert.rejects(choose(connectTarget('redirect.crew-probe.invalid:443'),async()=>[{address:'1.1.1.1',family:4},{address:'::1',family:6}]));
});
