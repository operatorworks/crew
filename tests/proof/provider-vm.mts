import {VM} from "@earendil-works/gondolin";
import {readFile} from "node:fs/promises";
const [imagePath,qemuPath]=process.argv.slice(2);
if (!imagePath || !qemuPath) throw new Error("Supply an owned systemd guest asset directory and QEMU path");
const vm=await VM.create({sandbox:{vmm:"qemu",qemuPath,accel:"kvm",cpu:"host",
 imagePath,netEnabled:false,autoRestart:false,append:"console=ttyAMA0 initramfs_async=1 lsm=lockdown,capability,landlock,yama,apparmor apparmor=1"},
 vfs:null,rootfs:{mode:"cow"},tmpfs:{},env:{},cpus:2,memory:"2G",startTimeoutMs:60000});
try {
 await vm.start();
 await vm.fs.writeFile("/tmp/provider-launcher.py",await readFile("deploy/provider/validation-launcher.py"));
 await vm.fs.writeFile("/tmp/provider-proof.sh",await readFile("tests/proof/provider-vm.sh"));
 await vm.fs.writeFile("/tmp/provider-vm-turns.py",await readFile("tests/proof/provider-vm-turns.py"));
 const r=await vm.exec(["/bin/bash","/tmp/provider-proof.sh"]);
 console.log(r.exitCode,r.stdout,r.stderr);if(r.exitCode)process.exitCode=1;
} finally {await vm.close();}
