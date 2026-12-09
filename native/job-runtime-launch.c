#define _GNU_SOURCE
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\"}\n",code); exit(1); }
}
static void trusted_file(const char *path,int executable) {
  require(path[0]=='/',"absolute_path_required");
  int fd=open(path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);struct stat info;
  require(fd>=0&&fstat(fd,&info)==0&&S_ISREG(info.st_mode)&&info.st_nlink==1&&
    (info.st_uid==0||info.st_uid==getuid())&&!(info.st_mode&0022)&&
    (!executable||(info.st_mode&0100)),"unsafe_runtime_program");
  close(fd);
}
int main(int argc,char **argv) {
  require(getuid()>=1000&&getuid()==geteuid()&&getgid()==getegid(),"unprivileged_runtime_required");
  require(argc==5&&argv[1][0]=='/',"invalid_runtime_arguments");
  int state=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat info;
  require(state>=3&&fstat(state,&info)==0&&info.st_uid==getuid()&&(info.st_mode&07777)==0700,"unsafe_runtime_state");
  require(flock(state,LOCK_EX|LOCK_NB)==0,"runtime_already_running");
  trusted_file(argv[2],1);trusted_file(argv[3],0);trusted_file(argv[4],0);
  require(fcntl(state,F_SETFD,0)==0,"runtime_lock_inheritance_failed");
  char descriptor[32];require(snprintf(descriptor,sizeof(descriptor),"%d",state)>0,"runtime_descriptor_failed");
  require(clearenv()==0&&setenv("PATH","/usr/sbin:/usr/bin:/sbin:/bin",1)==0&&
    setenv("LANG","C.UTF-8",1)==0&&setenv("CREW_RUNTIME_STATE_FD",descriptor,1)==0,"runtime_environment_failed");
  char *arguments[]={argv[2],argv[3],"--config",argv[4],NULL};
  execv(argv[2],arguments);require(0,"runtime_exec_failed");return 1;
}
