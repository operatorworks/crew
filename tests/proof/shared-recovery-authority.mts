/** Owned VM transport for a shared POSIX recovery fence. FUSE sync replies do
 * not flush RealFSProvider writes, so each mutation is durable before replying. */
import {constants} from 'node:fs';
import {lstat,open,realpath} from 'node:fs/promises';
import {dirname,join} from 'node:path';
import {RealFSProvider,SandboxVfsProvider,isWriteFlag,type VfsHookContext} from '@earendil-works/gondolin';

export async function sharedRecoveryAuthority(directory:string){
 if(await realpath(directory)!==directory)throw new Error('Private authority directory required');
 const info=await lstat(directory);
 if(!info.isDirectory() || info.uid!==process.getuid?.() || (info.mode&0o7777)!==0o700)throw new Error('Private authority directory required');
 const mutations:Array<{operation:string;synchronized:string[]}>=[];
 function name(value:string|undefined){
  if(!value || !value.startsWith('/') || value.includes('\0') || value.split('/').some(part=>part==='.' || part==='..'))throw new Error('Authority path refused');
  return join(directory,value.slice(1));
 }
 function fencePath(value:string|undefined){
  if(value!=='/fence' && !value?.startsWith('/fence/'))throw new Error('Only the owned fence may be mutated');
  return name(value);
 }
 async function sync(path:string){
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
  try{const metadata=await file.stat();if(!metadata.isFile()&&!metadata.isDirectory())throw new Error('Authority inode refused');await file.sync();}
  finally{await file.close();}
 }
 function mutation(context:VfsHookContext){
  switch(context.op){
   case 'open':return typeof context.flags==='string'?isWriteFlag(context.flags):
    typeof context.flags==='number' && Boolean(context.flags&(constants.O_WRONLY|constants.O_RDWR|constants.O_CREAT|constants.O_TRUNC|constants.O_APPEND));
   case 'mkdir':case 'rmdir':case 'unlink':case 'rename':case 'write':case 'writeFile':case 'truncate':case 'chmod':return true;
   default:return false;
  }
 }
 const provider=new SandboxVfsProvider(new RealFSProvider(directory),{
  before(context){
   if(['symlink','link','copyFile'].includes(context.op))throw new Error('Authority links and copies refused');
   if(!mutation(context))return;
   if(context.op==='rename'){fencePath(context.oldPath);fencePath(context.newPath);}
   else fencePath(context.path);
  },
  after(context){
   if(!mutation(context))return;
   return synchronizeMutation(context);
  },
 });
 async function synchronizeMutation(context:VfsHookContext){
   const synchronized:string[]=[];
   async function flush(path:string){if(synchronized.includes(path))return;await sync(path);synchronized.push(path);}
   if(context.op==='rename'){
    const previous=fencePath(context.oldPath),next=fencePath(context.newPath);
    await flush(next);await flush(dirname(next));await flush(dirname(previous));
   }else{
    const path=fencePath(context.path);
    if(context.op!=='unlink' && context.op!=='rmdir')await flush(path);
    await flush(dirname(path));
   }
   mutations.push({operation:context.op,synchronized:synchronized.map(path=>path.slice(directory.length)||'/')});
 }
 return {provider,mutations};
}
