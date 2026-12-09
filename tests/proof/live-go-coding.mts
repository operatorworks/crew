// Keep the default skip ahead of profile, SDK, VM, image and network imports.
if(process.env.CREW_GO_LIVE!=='1'){
 process.stdout.write('{"outcome":"skipped","reason":"CREW_GO_LIVE_not_enabled"}\n');
}else{
 try{
  const {runLiveGoCoding}=await import('./live-go-run.mts');
  const result=await runLiveGoCoding({enabled:process.env.CREW_GO_LIVE,model:process.env.CREW_GO_MODEL,
   imageDirectory:process.env.CREW_GO_VM_IMAGE??'',fixtureDirectory:process.env.CREW_GO_TOOL_IMAGES??'',qemu:process.env.CREW_GONDOLIN_QEMU_PATH??''});
  process.stdout.write(JSON.stringify(result)+'\n');
 }catch{
  process.stdout.write('{"outcome":"failed","reason":"verification_failed"}\n');process.exitCode=1;
 }
}
