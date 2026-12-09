#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <linux/fs.h>
#include <linux/magic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/sysmacros.h>
#include <sys/vfs.h>
#include <unistd.h>
static void need(int ok,const char *why){if(!ok){fprintf(stderr,"project fixture invariant: %s errno=%d\n",why,errno);exit(1);}}
static struct fsxattr metadata(int fd,unsigned int project,int directory){
 struct fsxattr x={0};need(ioctl(fd,FS_IOC_FSGETXATTR,&x)==0,"read project metadata");need(x.fsx_projid==project,"wrong inherited project id");
 if(directory){need((x.fsx_xflags&FS_XFLAG_PROJINHERIT)!=0,"project inheritance absent");}
 return x;
}
static void denied(int fd,struct fsxattr changed,unsigned int project,int directory){
 errno=0;int result=ioctl(fd,FS_IOC_FSSETXATTR,&changed);int error=errno;need(result==-1&&(error==EINVAL||error==EPERM),"project/inheritance mutation was not denied");metadata(fd,project,directory);
}
int main(int argc,char **argv){
 need(argc==5&&(strcmp(argv[4],"initialize")==0||strcmp(argv[4],"verify")==0),"project device loop-minor mode arguments");char *end=NULL;unsigned long project=strtoul(argv[1],&end,10);need(end&&!*end&&(project==10001||project==10002),"fixed project id");
 uintmax_t expected=strtoumax(argv[2],&end,10);need(end&&!*end,"device id");unsigned long loop_minor=strtoul(argv[3],&end,10);need(end&&!*end&&loop_minor<1048576,"loop minor");
 int root=open("/workspace",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);need(root>=0,"workspace root");struct stat st;struct statfs fs;
 need(fstat(root,&st)==0&&(uintmax_t)st.st_dev==expected&&fstatfs(root,&fs)==0&&fs.f_type==EXT4_SUPER_MAGIC,"actual new ext4 mount not visible");metadata(root,(unsigned int)project,1);
 if(strcmp(argv[4],"verify")==0){
  const char *paths[]={"workspace","home","cache","workspace/nested","home/nested","cache/nested","workspace/nested/inherited.txt","home/nested/inherited.txt","cache/nested/inherited.txt","workspace/fill.bin","home/fill.bin","cache/fill.bin","workspace/retry.bin","workspace/before.bin","home/after.bin"};
  unsigned int checked=0;
  for(size_t i=0;i<sizeof(paths)/sizeof(paths[0]);i++){
   int fd=openat(root,paths[i],O_RDONLY|O_NOFOLLOW|O_CLOEXEC);if(fd<0&&errno==ENOENT&&i>=9)continue;need(fd>=0,"persisted quota child missing");
   need(fstat(fd,&st)==0&&(uintmax_t)st.st_dev==expected,"persisted child wrong filesystem");metadata(fd,(unsigned int)project,i<6);checked++;close(fd);
  }
  printf("{\"project\":%lu,\"persistedProjectMetadata\":true,\"checked\":%u}\n",project,checked);close(root);return 0;
 }
 const char *names[]={"workspace","home","cache"};
 for(size_t i=0;i<3;i++){
  need(mkdirat(root,names[i],0700)==0,"create owned inherited child");int dir=openat(root,names[i],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);need(dir>=0,"open owned child");
  need(fstat(dir,&st)==0&&st.st_uid==getuid(),"child must be owned by the unprivileged caller");struct fsxattr x=metadata(dir,(unsigned int)project,1);
  need(ioctl(dir,FS_IOC_FSSETXATTR,&x)==0,"noop project ioctl positive control");
  struct fsxattr changed=x;changed.fsx_projid=0;denied(dir,changed,(unsigned int)project,1);changed=x;changed.fsx_projid=project==10001?10002:10001;denied(dir,changed,(unsigned int)project,1);
  changed=x;changed.fsx_xflags&=~FS_XFLAG_PROJINHERIT;denied(dir,changed,(unsigned int)project,1);
  unsigned int flags=0;need(ioctl(dir,FS_IOC_GETFLAGS,&flags)==0&&(flags&FS_PROJINHERIT_FL),"read inherited legacy flags");need(ioctl(dir,FS_IOC_SETFLAGS,&flags)==0,"noop legacy flag ioctl positive control");
  flags&=~FS_PROJINHERIT_FL;errno=0;int result=ioctl(dir,FS_IOC_SETFLAGS,&flags);int error=errno;need(result==-1&&(error==EINVAL||error==EPERM),"legacy inheritance clear not denied");metadata(dir,(unsigned int)project,1);
  need(mkdirat(dir,"nested",0700)==0,"nested child");int nested=openat(dir,"nested",O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);need(nested>=0,"nested open");metadata(nested,(unsigned int)project,1);
  int file=openat(nested,"inherited.txt",O_CREAT|O_EXCL|O_RDWR|O_NOFOLLOW|O_CLOEXEC,0600);need(file>=0,"inherited file");x=metadata(file,(unsigned int)project,0);need(ioctl(file,FS_IOC_FSSETXATTR,&x)==0,"noop file ioctl control");changed=x;changed.fsx_projid=0;denied(file,changed,(unsigned int)project,0);
  need(write(file,"fixture",7)==7&&fsync(file)==0&&fsync(nested)==0&&fsync(dir)==0,"persist inherited children");close(file);close(nested);close(dir);
 }
 need(mkdir("/tmp/quota-mount-attempt",0700)==0,"mount attempt directory");errno=0;int mounted=mount("none","/tmp/quota-mount-attempt","tmpfs",MS_NOSUID|MS_NODEV,"size=4096");int error=errno;need(mounted==-1&&error==EPERM,"container mount operation not denied");
 errno=0;int node=mknod("/tmp/quota-device-attempt",S_IFBLK|0600,makedev(7,(unsigned int)loop_minor));error=errno;need(node==-1&&error==EPERM,"block device creation not denied");
 printf("{\"project\":%lu,\"device\":%ju,\"ownedChildrenAndFilesInherited\":true,\"noopIoctlControlsSucceeded\":true,\"projectAndBothInheritanceMutationsDenied\":true,\"mountAndDeviceCreationDenied\":true}\n",project,expected);
 close(root);return 0;
}
