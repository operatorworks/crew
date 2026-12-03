#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\",\"errno\":%d}\n",code,errno);exit(71); }
}
#include "job-broker-path.h"
int main(int argc,char **argv) {
  require(getuid()==0&&geteuid()==0&&getgid()==0&&getegid()==0,"root_broker_required");
  require(argc==5,"invalid_broker_service_arguments");
  protected_path(argv[2],1);protected_path(argv[3],0);protected_path(argv[4],0);
  char resolved[PATH_MAX];struct stat info;
  require(argv[1][0]=='/'&&realpath(argv[1],resolved)&&!strcmp(argv[1],resolved),"unsafe_broker_state");
  protected_ancestors(argv[1],"unsafe_broker_state_parent");
  require(syscall(SYS_close_range,3u,~0u,0)==0,"broker_inherited_descriptor_close_failed");
  int state=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  require(state>=3&&fstat(state,&info)==0&&info.st_uid==0&&(info.st_mode&07777)==0700,"unsafe_broker_state");
  require(flock(state,LOCK_EX|LOCK_NB)==0,"broker_already_running");
  require(fcntl(state,F_SETFD,0)==0,"broker_lock_inheritance_failed");
  char descriptor[32];require(snprintf(descriptor,sizeof(descriptor),"%d",state)>0,"broker_descriptor_failed");
  require(setgroups(0,NULL)==0&&chdir("/")==0,"broker_service_identity_failed");umask(0077);
  require(clearenv()==0&&setenv("PATH","/usr/sbin:/usr/bin:/sbin:/bin",1)==0&&setenv("LANG","C.UTF-8",1)==0&&
    setenv("TZ","UTC",1)==0&&setenv("NODE_OPTIONS","",1)==0&&setenv("NODE_PATH","",1)==0&&
    setenv("CREW_BROKER_STATE_FD",descriptor,1)==0,"broker_service_environment_failed");
  char *arguments[]={argv[2],argv[3],"--config",argv[4],NULL};execv(argv[2],arguments);require(0,"broker_service_exec_failed");return 71;
}
