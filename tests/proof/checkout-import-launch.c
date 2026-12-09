#define _GNU_SOURCE
#include <grp.h>
#include <linux/capability.h>
#include <stdio.h>
#include <sys/stat.h>
#include "../../packaging/coding-tools/quota-guard.h"
int main(int argc,char **argv) {
  (void)argv;struct stat marker;
  struct __user_cap_header_struct header={.version=_LINUX_CAPABILITY_VERSION_3,.pid=0};struct __user_cap_data_struct caps[2]={{0}};
  if(argc!=1||getuid()!=0||geteuid()!=0||lstat("/run/crew-checkout-import-owned.json",&marker)||!S_ISREG(marker.st_mode)||marker.st_uid!=0||
    (marker.st_mode&07777)!=0444||setgroups(0,NULL)||setresgid(65534,65534,65534)||setresuid(65534,65534,65534)||
    syscall(SYS_capget,&header,caps)||caps[0].effective||caps[1].effective||caps[0].permitted||caps[1].permitted||caps[0].inheritable||caps[1].inheritable||install_job_quota_guard()) {
    fputs("checkout fixture privilege guard refused\n",stderr);return 71;
  }
  char *const command[]={"/usr/bin/node","--disable-sigusr1","/opt/crew-candidate-allocator/tests/proof/checkout-import-child.mts",NULL};
  execv(command[0],command);return 72;
}
