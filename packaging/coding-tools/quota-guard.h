#ifndef CREW_QUOTA_GUARD_H
#define CREW_QUOTA_GUARD_H
#include <errno.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/fs.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>
#if defined(__aarch64__)
#define CREW_QUOTA_ARCH AUDIT_ARCH_AARCH64
#elif defined(__x86_64__)
#define CREW_QUOTA_ARCH AUDIT_ARCH_X86_64
#else
#error Unsupported quota guard architecture
#endif
/* File owners can otherwise clear project inheritance or move files to
 * unaccounted project 0. Keep the container's existing seccomp filter too. */
static int install_job_quota_guard(void) {
  struct sock_filter rules[]={
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,arch)),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,CREW_QUOTA_ARCH,1,0),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,nr)),
#if defined(__x86_64__)
    BPF_JUMP(BPF_JMP|BPF_JGE|BPF_K,0x40000000u,0,1),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_KILL_PROCESS),
#endif
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,SYS_ioctl,0,5),
    BPF_STMT(BPF_LD|BPF_W|BPF_ABS,offsetof(struct seccomp_data,args[1])),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,FS_IOC_FSSETXATTR,2,0),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,FS_IOC_SETFLAGS,1,0),
    BPF_JUMP(BPF_JMP|BPF_JEQ|BPF_K,FS_IOC32_SETFLAGS,0,1),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ERRNO|EPERM),
    BPF_STMT(BPF_RET|BPF_K,SECCOMP_RET_ALLOW),
  };
  struct sock_fprog program={.len=(unsigned short)(sizeof(rules)/sizeof(rules[0])),.filter=rules};
  if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)) return -1;
  return (int)syscall(SYS_seccomp,SECCOMP_SET_MODE_FILTER,0,&program);
}
#endif
