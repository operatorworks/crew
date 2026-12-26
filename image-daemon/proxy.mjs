import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {request} from 'node:http';
import {join} from 'node:path';

const {CREW_IMAGE_STATE, CREW_IMAGE_BIND, CREW_IMAGE_PORT, CREW_IMAGE_PEER_SHA256} = process.env;
if (!CREW_IMAGE_BIND || !/^[a-f0-9]{64}$/.test(CREW_IMAGE_PEER_SHA256 ?? '')) throw Error('missing private configuration');
const server=createServer({
  ca:readFileSync(process.env.CREW_IMAGE_CA),key:readFileSync(process.env.CREW_IMAGE_SERVER_KEY),
  cert:readFileSync(process.env.CREW_IMAGE_SERVER_CERT),requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.3',
}, (req,res)=>{
  const identity=req.socket.getPeerCertificate().fingerprint256?.replaceAll(':','').toLowerCase();
  if(identity!==CREW_IMAGE_PEER_SHA256){res.writeHead(403).end();return;}
  const length=req.headers['content-length'] ?? '0';
  if(!/^\d{1,8}$/.test(length) || Number(length)>44*1024**2+65536 || req.headers['transfer-encoding']){
    res.writeHead(413).end();return;
  }
  const inner=request({socketPath:join(CREW_IMAGE_STATE,'worker.sock'),method:req.method,path:req.url,
    headers:{'content-length':length,...Object.fromEntries(['journal-installation','journal-generation','operation-digest']
      .filter(name=>typeof req.headers[name]==='string').map(name=>[name,req.headers[name]]))},timeout:10000},reply=>{
    res.writeHead(reply.statusCode,{'content-type':reply.headers['content-type'],'content-length':reply.headers['content-length']});
    reply.on('error',()=>res.destroy());
    reply.pipe(res);
  });
  inner.on('timeout',()=>inner.destroy());
  inner.on('error',()=>{if(!res.headersSent)res.writeHead(503);res.end();});
  res.on('close',()=>inner.destroy());
  req.pipe(inner);
});
server.requestTimeout=15000;
server.listen(Number(CREW_IMAGE_PORT),CREW_IMAGE_BIND,()=>process.send?.({port:server.address().port}));
