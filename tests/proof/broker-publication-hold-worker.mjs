import assert from 'node:assert/strict';
import { createInterface } from 'node:readline';
import { z } from 'zod';

assert.equal(process.pid,1);assert.equal(process.getuid(),2000);assert.equal(process.getgid(),2000);
const lines=createInterface({input:process.stdin});
for await(const line of lines) {
  const command=z.strictObject({outcome:z.enum(['unknown','completed'])}).parse(JSON.parse(line));
  process.stdout.write('started\n');
  if(command.outcome==='unknown') {setInterval(()=>{},1000);await new Promise(()=>{});}
  process.stdout.write('completed\n');break;
}
lines.close();
