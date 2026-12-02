#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\"}\n",code);exit(1); }
}
int main(int argc,char **argv) {
  require(getuid()>=1000&&getuid()==geteuid()&&getgid()==getegid(),"unprivileged_worker_required");
  require(argc==2&&argv[1][0],"invalid_worker_parent");
  for(const char *p=argv[1];*p;p++) require(*p>='0'&&*p<='9',"invalid_worker_parent");
  errno=0;char *end=NULL;long parent=strtol(argv[1],&end,10);
  require(!errno&&end&&!*end&&parent>0&&parent<=INT_MAX,"invalid_worker_parent");
  require(prctl(PR_SET_PDEATHSIG,SIGKILL)==0&&getppid()==(pid_t)parent,"worker_parent_changed");
  struct stat info;
  require(fstat(3,&info)==0&&S_ISDIR(info.st_mode)&&info.st_uid==getuid()&&(info.st_mode&07777)==0700,"unsafe_worker_directory");
  if(flock(3,LOCK_EX|LOCK_NB)!=0) {
    if(errno==EWOULDBLOCK) { fprintf(stderr,"{\"code\":\"worker_already_running\"}\n");return 73; }
    require(0,"worker_lock_failed");
  }
  // Descriptor 3 shares the parent's open file description. Exiting this helper
  // leaves the kernel lock held by the parent's original descriptor.
  printf("{\"pid\":%ld,\"device\":\"%ju\",\"inode\":\"%ju\"}\n",(long)getpid(),(uintmax_t)info.st_dev,(uintmax_t)info.st_ino);
  require(fflush(stdout)==0,"worker_lock_reply_failed");return 0;
}
