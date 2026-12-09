#define _GNU_SOURCE
#include <linux/capability.h>
#include <stdio.h>
#include "quota-guard.h"
int main(int argc,char **argv) {
  (void)argv;
  struct __user_cap_header_struct header={.version=_LINUX_CAPABILITY_VERSION_3,.pid=0};struct __user_cap_data_struct caps[2]={{0}};
  if(argc!=1||getuid()!=65534||geteuid()!=65534||getgid()!=65534||getegid()!=65534||syscall(SYS_capget,&header,caps)||
    caps[0].effective||caps[1].effective||caps[0].permitted||caps[1].permitted||caps[0].inheritable||caps[1].inheritable||install_job_quota_guard()) {
    fputs("{\"code\":\"checkout_launcher_refused\"}\n",stderr);return 71;
  }
  char *const command[]={"/usr/local/bin/node","--disable-sigusr1","/opt/crew-checkout/src/service/job-checkout-worker.ts",NULL};
  execv(command[0],command);fputs("{\"code\":\"checkout_exec_failed\"}\n",stderr);return 71;
}
