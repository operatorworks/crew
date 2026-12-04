#define _GNU_SOURCE
#include <errno.h>
#include <linux/fs.h>
#include <stdio.h>
#include <sys/ioctl.h>
static int denied(unsigned long request) { errno=0;(void)ioctl(-1,request,0);return errno; }
int main(void) {
  int project=denied(FS_IOC_FSSETXATTR),flags=denied(FS_IOC_SETFLAGS),compat=denied(FS_IOC32_SETFLAGS),read=denied(FS_IOC_FSGETXATTR);
  if(printf("{\"project\":%d,\"flags\":%d,\"compat\":%d,\"inspection\":%d}\n",project,flags,compat,read)<0) return 1;
  return project==EPERM&&flags==EPERM&&compat==EPERM&&read==EBADF?0:1;
}
