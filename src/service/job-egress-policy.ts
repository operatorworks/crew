import {BlockList,isIP} from 'node:net';
import {parseTarget,resolveTarget,type TargetPolicy,type ResolvedAddress} from './webhook-target.ts';
export class Denied extends Error {constructor(){super('egress_denied');}}
const policy={allowInsecure:false};
function checked(target:URL,raw:string):URL{
 if(Buffer.byteLength(raw)>2048||raw!==raw.trim()||raw.includes('#')||target.username||target.password)throw new Denied();
 // Reuse the strict hostname/IP parser without ever enabling its private-address option.
 parseTarget(`https://${target.hostname}/`,policy);
 return target;
}
export function httpTarget(raw:string):URL{
 let target:URL;try{target=new URL(raw);}catch{throw new Denied();}
 if(target.protocol!=='http:'||target.port!=='')throw new Denied();
 return checked(target,raw);
}
export function connectTarget(raw:string):URL{
 let target:URL;try{target=new URL(`https://${raw}/`);}catch{throw new Denied();}
 if(target.pathname!=='/'||target.search||target.port!==''||raw.toLowerCase()!==`${target.hostname}:443`.toLowerCase())throw new Denied();
 return checked(target,raw);
}
export function sameAddress(a:string,b:string):boolean{
 const family=isIP(a);if(!family||isIP(b)!==family)return false;
 const list=new BlockList();list.addAddress(a,family===4?'ipv4':'ipv6');return list.check(b,family===4?'ipv4':'ipv6');
}
export async function choose(target:URL,lookup:TargetPolicy['lookup'],controlAddresses:readonly string[]=[]):Promise<ResolvedAddress>{
 const answers=await resolveTarget(target,{...policy,...(lookup?{lookup}:{})});
 if(answers.length>32||answers.some(answer=>isIP(answer.address)!==answer.family||controlAddresses.some(blocked=>sameAddress(blocked,answer.address))))throw new Denied();
 return answers[0];
}
