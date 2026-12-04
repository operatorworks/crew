#include <inttypes.h>
#include <linux/fs.h>
#include <linux/mount.h>
#include <sys/ioctl.h>
#include <sys/quota.h>
#include <sys/statvfs.h>

struct broker_views {
  int files[4];
  unsigned long long inodes[4],root_inode,device,hard_bytes,hard_inodes;
  unsigned int project;
  int read_only;
};
static uintmax_t view_number(const char *text,uintmax_t minimum,uintmax_t maximum) {
  require(text&&*text,"invalid_broker_view_identity");
  for(const char *p=text;*p;p++) require(*p>='0'&&*p<='9',"invalid_broker_view_identity");
  char *end=NULL;errno=0;uintmax_t value=strtoumax(text,&end,10);
  require(!errno&&end&&!*end&&value>=minimum&&value<=maximum,"invalid_broker_view_identity");return value;
}
static struct stat view_metadata(int file,dev_t device,unsigned int project,uid_t uid,gid_t gid) {
  struct stat info;struct fsxattr metadata={0};
  require(file>=0&&fstat(file,&info)==0&&info.st_dev==device&&S_ISDIR(info.st_mode)&&info.st_uid==uid&&info.st_gid==gid&&
    (info.st_mode&07777)==0700&&ioctl(file,FS_IOC_FSGETXATTR,&metadata)==0&&metadata.fsx_projid==project&&
    (metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"unsafe_broker_view");return info;
}
static void protected_view_ancestors(const char *path) {
  char resolved[PATH_MAX];require(realpath(path,resolved)&&!strcmp(path,resolved),"unsafe_broker_view_ancestor");
  protected_ancestors(path,"unsafe_broker_view_ancestor");
}
static struct broker_views prepare_views(const char *path,const char *project_text,const char *inode_text,const char *mode,
  const char *attempt,uid_t uid,gid_t gid) {
  protected_view_ancestors(path);
  struct broker_views views={.project=(unsigned int)view_number(project_text,1000000,INT_MAX)};
  require(!strcmp(mode,"mutation")||!strcmp(mode,"read_only"),"invalid_broker_view_mode");views.read_only=!strcmp(mode,"read_only");
  int root=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat info;struct statfs fs;struct dqblk quota={0};
  require(root>=0&&fstat(root,&info)==0&&fstatfs(root,&fs)==0&&fs.f_type==EXT4_SUPER_MAGIC&&!(fs.f_flags&ST_RDONLY)&&
    (fs.f_flags&(ST_NODEV|ST_NOSUID))==(ST_NODEV|ST_NOSUID),"unsafe_broker_view_filesystem");
  info=view_metadata(root,info.st_dev,views.project,0,0);
  require((uintmax_t)info.st_ino==view_number(inode_text,1,UINTMAX_MAX)&&
    syscall(SYS_quotactl_fd,root,QCMD(Q_GETQUOTA,PRJQUOTA),(int)views.project,&quota)==0&&(quota.dqb_valid&QIF_ALL)==QIF_ALL&&
    quota.dqb_bhardlimit&&!quota.dqb_bsoftlimit&&quota.dqb_ihardlimit&&!quota.dqb_isoftlimit,"broker_view_quota_unproven");
  views.root_inode=(unsigned long long)info.st_ino;views.device=(unsigned long long)info.st_dev;
  views.hard_bytes=(unsigned long long)quota.dqb_bhardlimit*1024;views.hard_inodes=(unsigned long long)quota.dqb_ihardlimit;
  const char *names[]={"work","home","tmp","output"};
  for(int i=0;i<4;i++) {
    int parent=openat(root,names[i],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    view_metadata(parent,info.st_dev,views.project,uid,gid);
    int file=parent;
    if(i) {
      require(mkdirat(parent,attempt,0700)==0,"broker_attempt_view_already_exists");
      file=openat(parent,attempt,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
      require(file>=0&&fchown(file,uid,gid)==0&&fsync(file)==0&&fsync(parent)==0,"broker_attempt_view_persistence_failed");close(parent);
    }
    views.inodes[i]=(unsigned long long)view_metadata(file,info.st_dev,views.project,uid,gid).st_ino;views.files[i]=file;
  }
  require(fsync(root)==0&&close(root)==0,"broker_view_persistence_failed");return views;
}
static void view_attributes(const char *path,uint64_t set,uint64_t clear,unsigned int flags) {
  struct mount_attr attributes={.attr_set=set,.attr_clr=clear};
  require(syscall(SYS_mount_setattr,AT_FDCWD,path,flags,&attributes,sizeof(attributes))==0,"broker_view_mount_policy_failed");
}
static void bind_view(int file,const char *path,int read_only) {
  char source[64];require(snprintf(source,sizeof(source),"/proc/self/fd/%d",file)>0,"broker_view_descriptor_failed");
  require(mount(source,path,NULL,MS_BIND,NULL)==0,"broker_view_bind_failed");
  view_attributes(path,MOUNT_ATTR_NOSUID|MOUNT_ATTR_NODEV|(read_only?MOUNT_ATTR_RDONLY:0),read_only?0:MOUNT_ATTR_RDONLY,0);
}
static void private_views(struct broker_views *views,const char *path,const char *attempt,uid_t uid,gid_t gid) {
  // Bind sources must refer to this mount namespace's cloned mount tree.
  // Compare each reopened directory with the retained pre-fork identity.
  int root=open(path,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  struct stat root_info=view_metadata(root,(dev_t)views->device,views->project,0,0);
  require((unsigned long long)root_info.st_ino==views->root_inode,"broker_view_replaced");
  const char *names[]={"work","home","tmp","output"};
  for(int i=0;i<4;i++) {
    int parent=openat(root,names[i],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC),file=parent;
    if(i) { file=openat(parent,attempt,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);close(parent); }
    struct stat info=view_metadata(file,(dev_t)views->device,views->project,uid,gid);
    require((unsigned long long)info.st_ino==views->inodes[i]&&close(views->files[i])==0,"broker_view_replaced");views->files[i]=file;
  }
  require(close(root)==0,"broker_view_descriptor_close_failed");
  const char *masks[]={"/home","/root","/run"};
  for(int i=0;i<3;i++) require(mount("none",masks[i],"tmpfs",MS_NOSUID|MS_NODEV|MS_NOEXEC,"size=1048576,nr_inodes=64,mode=0755")==0,"broker_private_mask_failed");
  require(mkdir("/run/crew-worker",0755)==0&&chmod("/run/crew-worker",0755)==0,"broker_private_targets_failed");
  const char *targets[]={"/run/crew-worker/work","/run/crew-worker/home","/run/crew-worker/tmp","/run/crew-worker/output"};
  for(int i=0;i<4;i++) require(mkdir(targets[i],0700)==0,"broker_private_targets_failed");
  view_attributes("/",MOUNT_ATTR_RDONLY,0,AT_RECURSIVE);
  for(int i=0;i<4;i++) { bind_view(views->files[i],targets[i],i==0&&views->read_only); }
  bind_view(views->files[2],"/tmp",0);bind_view(views->files[2],"/var/tmp",0);
  for(int i=0;i<4;i++) require(close(views->files[i])==0,"broker_view_descriptor_close_failed");
  require(chdir(targets[0])==0,"broker_working_directory_failed");
}
