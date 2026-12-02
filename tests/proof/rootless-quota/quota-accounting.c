#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/magic.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/quota.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/vfs.h>
#include <unistd.h>
static void need(int ok,const char *why){if(!ok){perror(why);exit(1);}}
int main(int argc,char **argv){
 need(argc==4,"quota accounting arguments");
 char *end=NULL;errno=0;unsigned long id=strtoul(argv[2],&end,10);need(!errno&&end&&!*end&&(id==10001||id==10002),"fixed project id");
 errno=0;uintmax_t expected=strtoumax(argv[3],&end,10);need(!errno&&end&&!*end,"expected owned filesystem device");
 int fd=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);need(fd>=0,"open owned filesystem root");
 struct stat info;struct statfs fs;need(fstat(fd,&info)==0&&(uintmax_t)info.st_dev==expected&&fstatfs(fd,&fs)==0&&fs.f_type==EXT4_SUPER_MAGIC,"expected ext4 filesystem");
 need(syncfs(fd)==0,"sync only owned filesystem");
 struct dqblk q={0};need(syscall(SYS_quotactl_fd,fd,QCMD(Q_GETQUOTA,PRJQUOTA),(int)id,&q)==0,"actual kernel project quota read");
 need((q.dqb_valid&QIF_ALL)==QIF_ALL,"incomplete quota accounting");
 printf("{\"project\":%lu,\"device\":%ju,\"blockHardKiB\":%ju,\"blockSoftKiB\":%ju,\"spaceBytes\":%ju,\"inodeHard\":%ju,\"inodeSoft\":%ju,\"inodes\":%ju,\"filesystemBlocks\":%ju,\"filesystemFreeBlocks\":%ju,\"filesystemAvailableBlocks\":%ju,\"blockSize\":%jd}\n",id,(uintmax_t)info.st_dev,(uintmax_t)q.dqb_bhardlimit,(uintmax_t)q.dqb_bsoftlimit,(uintmax_t)q.dqb_curspace,(uintmax_t)q.dqb_ihardlimit,(uintmax_t)q.dqb_isoftlimit,(uintmax_t)q.dqb_curinodes,(uintmax_t)fs.f_blocks,(uintmax_t)fs.f_bfree,(uintmax_t)fs.f_bavail,(intmax_t)fs.f_bsize);
 close(fd);return 0;
}
