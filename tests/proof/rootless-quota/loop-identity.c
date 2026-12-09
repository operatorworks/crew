#define _GNU_SOURCE
#include <fcntl.h>
#include <inttypes.h>
#include <linux/loop.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/ioctl.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <unistd.h>
static void need(int ok,const char *why){if(!ok){perror(why);exit(1);}}
int main(int argc,char **argv){
 need(argc==3,"loop identity arguments");
 int backing=open(argv[2],O_RDONLY|O_NOFOLLOW|O_CLOEXEC);need(backing>=0,"open owned image");
 struct stat file;need(fstat(backing,&file)==0,"image stat");
 need(S_ISREG(file.st_mode)&&file.st_uid==0&&file.st_nlink==1&&(file.st_mode&0777)==0600&&file.st_size==256LL*1024*1024,"owned bounded image identity");
 int loop=open(argv[1],O_RDONLY|O_NONBLOCK|O_NOFOLLOW|O_CLOEXEC);need(loop>=0,"open recorded loop");
 struct stat device;need(fstat(loop,&device)==0&&S_ISBLK(device.st_mode)&&major(device.st_rdev)==7,"recorded device is a loop");
 struct loop_info64 info={0};need(ioctl(loop,LOOP_GET_STATUS64,&info)==0,"read loop metadata");
 need(info.lo_device==(uint64_t)file.st_dev&&info.lo_inode==(uint64_t)file.st_ino&&info.lo_offset==0&&info.lo_sizelimit==0&&info.lo_number==minor(device.st_rdev)&&!(info.lo_flags&LO_FLAGS_READ_ONLY),"loop does not exclusively match owned image");
 printf("{\"loopMajor\":%u,\"loopMinor\":%u,\"backingDevice\":%ju,\"backingInode\":%ju,\"size\":%jd,\"offset\":0,\"sizeLimit\":0}\n",major(device.st_rdev),minor(device.st_rdev),(uintmax_t)file.st_dev,(uintmax_t)file.st_ino,(intmax_t)file.st_size);
 close(loop);close(backing);return 0;
}
