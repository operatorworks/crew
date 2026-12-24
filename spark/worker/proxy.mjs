import {readFileSync} from 'node:fs';
import {createServer} from 'node:https';
import {request} from 'node:http';
import {join} from 'node:path';

const {OP_SPARK_STATE, OP_SPARK_BIND, OP_SPARK_PORT, OP_SPARK_PEER_SHA256} = process.env;
if (!OP_SPARK_BIND || !/^[a-f0-9]{64}$/.test(OP_SPARK_PEER_SHA256 ?? '')) throw Error('missing private configuration');
const server=createServer({
  ca:readFileSync(process.env.OP_SPARK_CA),key:readFileSync(process.env.OP_SPARK_SERVER_KEY),
  cert:readFileSync(process.env.OP_SPARK_SERVER_CERT),requestCert:true,rejectUnauthorized:true,minVersion:'TLSv1.3',
}, (req,res)=>{
  const identity=req.socket.getPeerCertificate().fingerprint256?.replaceAll(':','').toLowerCase();
  if(identity!==OP_SPARK_PEER_SHA256){res.writeHead(403).end();return;}
  const length=req.headers['content-length'] ?? '0';
  if(!/^\d{1,8}$/.test(length) || Number(length)>32*1024**2+65540 || req.headers['transfer-encoding']){
    res.writeHead(413).end();return;
  }
  const inner=request({socketPath:join(OP_SPARK_STATE,'worker.sock'),method:req.method,path:req.url,
    headers:{'content-length':length},timeout:10000},reply=>{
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
server.listen(Number(OP_SPARK_PORT),OP_SPARK_BIND,()=>process.send?.({port:server.address().port}));
