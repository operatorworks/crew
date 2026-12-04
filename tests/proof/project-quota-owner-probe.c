#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <linux/fs.h>
#include <linux/capability.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>
#include "../../packaging/coding-tools/quota-guard.h"
int main(int argc,char **argv) {
  const char prefix[]="/var/lib/crew-candidate-allocator-proof/pool/";
  if(getuid()!=0||(argc!=2&&argc!=3)||strncmp(argv[1],prefix,sizeof(prefix)-1)) return 71;
  int directory=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat info;struct fsxattr original={0};
  if(directory<0||fstat(directory,&info)||info.st_uid!=65536||ioctl(directory,FS_IOC_FSGETXATTR,&original)||!original.fsx_projid) return 72;
  pid_t child=fork();if(child<0) return 73;
  if(!child) {
    if(fchdir(directory)||close(directory)) _exit(81);
    if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)||setgroups(0,NULL)||setresgid(65536,65536,65536)||setresuid(65536,65536,65536)) _exit(74);
    struct __user_cap_header_struct header={.version=_LINUX_CAPABILITY_VERSION_3,.pid=0};struct __user_cap_data_struct caps[2]={{0}};
    if(syscall(SYS_capset,&header,caps)||prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)||syscall(SYS_capget,&header,caps)||
      caps[0].effective||caps[1].effective||caps[0].permitted||caps[1].permitted||caps[0].inheritable||caps[1].inheritable) _exit(80);
    if(argc==3&&(strcmp(argv[2],"--guarded")||install_job_quota_guard())) _exit(83);
    directory=open(".",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if(directory<0) _exit(82);
    struct fsxattr changed=original;changed.fsx_xflags&=~FS_XFLAG_PROJINHERIT;
    int flag_changed=ioctl(directory,FS_IOC_FSSETXATTR,&changed)==0,flag_errno=errno;
    changed.fsx_projid=0;int project_changed=ioctl(directory,FS_IOC_FSSETXATTR,&changed)==0,project_errno=errno;
    int file=openat(directory,".quota-owner-probe",O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW|O_CLOEXEC,0600);struct fsxattr actual={0};
    if(file<0||ioctl(file,FS_IOC_FSGETXATTR,&actual)||close(file)) _exit(75);
    printf("{\"originalProjectId\":%u,\"fileProjectId\":%u,\"flagChanged\":%s,\"flagErrno\":%d,\"projectChanged\":%s,\"projectErrno\":%d}\n",
      original.fsx_projid,actual.fsx_projid,flag_changed?"true":"false",flag_errno,project_changed?"true":"false",project_errno);
    if(fflush(stdout)) _exit(76);
    _exit(0);
  }
  int status=0;if(waitpid(child,&status,0)!=child) return 77;
  if(ioctl(directory,FS_IOC_FSSETXATTR,&original)||unlinkat(directory,".quota-owner-probe",0)||fsync(directory)||close(directory)) return 78;
  return WIFEXITED(status)?WEXITSTATUS(status):79;
}
