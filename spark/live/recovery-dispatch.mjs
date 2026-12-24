import {readFile} from 'node:fs/promises';
import {setTimeout as delay} from 'node:timers/promises';
import pg from 'pg';
import {sparkImage} from '@operatorworks/switchboard/spark/image';
import {openSparkLlama} from '@operatorworks/switchboard/spark/llama';
import {dispatchSpark} from '../../src/service/spark-dispatcher.ts';
import {MemberStore} from '../../src/service/store.ts';

if(process.env.OP_SPARK_E2E!=='1' || !process.send)throw Error('owned live test child required');
const env=process.env,signal=new AbortController().signal;
const [ca,cert,key]=await Promise.all([env.OP_SPARK_CA,env.OP_SPARK_CLIENT_CERT,env.OP_SPARK_CLIENT_KEY].map(p=>readFile(p)));
const options={origin:env.OP_SPARK_ORIGIN,ca,cert,key};
const image=await sparkImage.open(options,signal);
if(image.kind!=='ok')throw Error('image adapter unavailable');
const real=image.value,llama=openSparkLlama(options);
const store=new MemberStore(new pg.Pool({connectionString:env.DATABASE_URL,max:2}));
const [fault]=process.argv.slice(2);
const adapter={...real,async submit(...args){
  const reply=await real.submit(...args);
  if(fault==='lose-acceptance' && reply.kind==='ok'){
    process.send({event:'worker-accepted',id:args[0]});
    await new Promise(()=>{});
  }
  return reply;
},async result(...args){
  // Pause before fetching or acknowledging a durable result. Restarting the
  // real supervisor here exercises retention across process death.
  if(fault==='hold-result')return {kind:'error',error:{code:'unavailable',message:'qualification pause'}};
  return real.result(...args);
}};
for(;;){
  const worked=await dispatchSpark(store,adapter,llama,signal);
  await delay(worked?25:100);
}
