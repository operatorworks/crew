import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,writeFile,rm,chmod} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';

test('default Go CLI skips before unreadable profile, SDK, runtime or network access',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'crew-go-skip-'));
 try{
  const profile=join(directory,'.profile');await writeFile(profile,'UNREADABLE_PRIVATE_SENTINEL');await chmod(profile,0);
  const trap=join(directory,'trap.mjs');
  await writeFile(trap,`import {promises as fs} from 'node:fs';
import http from 'node:http';import https from 'node:https';
const refuse=kind=>{process.stderr.write('UNEXPECTED_ACCESS:'+kind);process.exit(88);};
const original=fs.open;fs.open=(path,...rest)=>String(path).endsWith('.profile')?refuse('profile'):original(path,...rest);
globalThis.fetch=()=>refuse('fetch');http.request=()=>refuse('http');https.request=()=>refuse('https');
`);
  const result=spawnSync(process.execPath,['--import',trap,'tests/proof/live-go-coding.mts'],{
   cwd:new URL('../../',import.meta.url),env:{PATH:process.env.PATH,HOME:directory,CREW_GO_LIVE:'0',DD_TRACE_ENABLED:'false',DD_REMOTE_CONFIGURATION_ENABLED:'false',DD_INSTRUMENTATION_TELEMETRY_ENABLED:'false'},encoding:'utf8',timeout:10000});
  assert.equal(result.status,0,result.stderr);assert.equal(result.stderr,'');assert.deepEqual(JSON.parse(result.stdout),{outcome:'skipped',reason:'CREW_GO_LIVE_not_enabled'});
 }finally{await chmod(join(directory,'.profile'),0o600);await rm(directory,{recursive:true,force:true});}
});
