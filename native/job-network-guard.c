#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <sched.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\",\"errno\":%d}\n",code,errno); exit(1); }
}
static uintmax_t number(const char *text,uintmax_t minimum) {
  require(text&&*text,"invalid_namespace_identity");
  for(const char *p=text;*p;p++) require(*p>='0'&&*p<='9',"invalid_namespace_identity");
  char *end=NULL;errno=0;uintmax_t value=strtoumax(text,&end,10);
  require(!errno&&end&&!*end&&value>=minimum,"invalid_namespace_identity");return value;
}
int main(int argc,char **argv) {
  require(getuid()==0&&geteuid()==0,"rootless_user_namespace_required");
  require(argc>=6&&argc<=70,"invalid_namespace_arguments");
  uintmax_t initial=number(argv[2],1),expected=number(argv[3],1),host_uid=number(argv[4],1000);
  require(host_uid<UINT_MAX&&expected!=initial,"private_namespace_required");
  FILE *map=fopen("/proc/self/uid_map","re");uintmax_t inside=0,outside=0,length=0;
  require(map&&fscanf(map,"%ju %ju %ju",&inside,&outside,&length)==3&&fclose(map)==0&&inside==0&&outside==host_uid&&length==1,"initial_user_namespace_refused");
  char path[128];int count=snprintf(path,sizeof(path),"/run/user/%ju/dockerd-rootless/netns",host_uid);
  require(count>0&&(size_t)count<sizeof(path)&&!strcmp(path,argv[1]),"unexpected_namespace_path");
  int target=open(path,O_RDONLY|O_CLOEXEC|O_NOFOLLOW);struct stat before,after;
  require(target>=0&&fstat(target,&before)==0&&(uintmax_t)before.st_ino==expected&&(uintmax_t)before.st_ino!=initial,"namespace_identity_changed");
  // Hold the opened namespace, rather than looking its path up again after the
  // identity check. A daemon restart cannot redirect this command into another
  // namespace between verification and entry.
  require(setns(target,CLONE_NEWNET)==0,"private_namespace_entry_failed");
  int current=open("/proc/self/ns/net",O_RDONLY|O_CLOEXEC);
  require(current>=0&&fstat(current,&after)==0&&after.st_dev==before.st_dev&&after.st_ino==before.st_ino,"private_namespace_readback_failed");
  close(current);close(target);
  require(clearenv()==0&&setenv("PATH","/usr/sbin:/usr/bin:/sbin:/bin",1)==0&&setenv("LANG","C.UTF-8",1)==0,"namespace_environment_failed");
  pid_t child=fork();require(child>=0,"namespace_command_fork_failed");
  if(child==0) { execvp(argv[5],argv+5);require(0,"namespace_command_failed"); }
  // Retain inherited runtime lock descriptors even if a utility closes its own
  // extra descriptors. A replacement manager waits for this mutation to finish.
  int status=0;pid_t finished;
  do { finished=waitpid(child,&status,0); } while(finished<0&&errno==EINTR);
  require(finished==child,"namespace_command_wait_failed");
  if(WIFEXITED(status)) return WEXITSTATUS(status);
  if(WIFSIGNALED(status)) return 128+WTERMSIG(status);
  require(0,"namespace_command_status_unproven");return 1;
}
