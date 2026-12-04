#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <linux/fs.h>
#include <linux/fiemap.h>
#include <linux/loop.h>
#include <linux/magic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/file.h>
#include <sys/quota.h>
#include <sys/stat.h>
#include <sys/statvfs.h>
#include <sys/syscall.h>
#include <sys/sysmacros.h>
#include <sys/vfs.h>
#include <unistd.h>

static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\",\"errno\":%d}\n",code,errno); exit(1); }
}
static uintmax_t number(const char *s,uintmax_t minimum,uintmax_t maximum) {
  require(s&&*s&&*s!='-'&&*s!='+',"invalid_number");
  for(const char *p=s;*p;p++) require(*p>='0'&&*p<='9',"invalid_number");
  char *end=NULL;errno=0;uintmax_t value=strtoumax(s,&end,10);
  require(!errno&&end&&!*end&&value>=minimum&&value<=maximum,"invalid_number");return value;
}
static void uuid(const char *s) {
  require(strlen(s)==36,"invalid_job_id");
  for(int i=0;i<36;i++) require((i==8||i==13||i==18||i==23)?s[i]=='-':((s[i]>='0'&&s[i]<='9')||(s[i]>='a'&&s[i]<='f')),"invalid_job_id");
}
static struct dqblk quota(int fd,unsigned int project,int *exists) {
  struct dqblk result={0};errno=0;
  int status=(int)syscall(SYS_quotactl_fd,fd,QCMD(Q_GETQUOTA,PRJQUOTA),(int)project,&result);
  if(status<0&&errno==ESRCH) { *exists=0;return result; }
  require(status==0&&(result.dqb_valid&QIF_ALL)==QIF_ALL,"quota_read_failed");*exists=1;return result;
}
static struct fsxattr project_metadata(int fd) {
  struct fsxattr result={0};require(ioctl(fd,FS_IOC_FSGETXATTR,&result)==0,"project_metadata_unavailable");return result;
}
static void print_quota(unsigned int project,struct dqblk value,int exists) {
  printf("{\"projectId\":%u,\"exists\":%s,\"spaceBytes\":%ju,\"inodes\":%ju,\"hardBytes\":%ju,\"hardInodes\":%ju}\n",
    project,exists?"true":"false",(uintmax_t)value.dqb_curspace,(uintmax_t)value.dqb_curinodes,(uintmax_t)value.dqb_bhardlimit*1024,(uintmax_t)value.dqb_ihardlimit);
}
static int open_directory_at(int parent,const char *name,dev_t device) {
  int fd=openat(parent,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  struct stat info;require(fd>=0&&fstat(fd,&info)==0&&info.st_dev==device&&S_ISDIR(info.st_mode),"unsafe_directory");return fd;
}
static void require_empty(int fd) {
  DIR *directory=fdopendir(dup(fd));require(directory!=NULL,"directory_unreadable");
  errno=0;struct dirent *entry;
  while((entry=readdir(directory))) require(!strcmp(entry->d_name,".")||!strcmp(entry->d_name,".."),"unexpected_existing_files");
  require(errno==0&&closedir(directory)==0,"directory_unreadable");
}
static int broker_directory(int parent,const char *name,dev_t device,unsigned int project,uid_t uid,gid_t gid,int create) {
  if(create) require(mkdirat(parent,name,0700)==0||errno==EEXIST,"broker_directory_unavailable");
  int fd=open_directory_at(parent,name,device);struct stat info;struct fsxattr metadata=project_metadata(fd);
  require(fstat(fd,&info)==0&&(info.st_mode&07777)==0700,"broker_directory_mode_conflict");
  if(create&&metadata.fsx_projid!=project) {
    require(info.st_uid==0&&metadata.fsx_projid==0,"broker_project_conflict");require_empty(fd);
    metadata.fsx_projid=project;metadata.fsx_xflags|=FS_XFLAG_PROJINHERIT;
    require(ioctl(fd,FS_IOC_FSSETXATTR,&metadata)==0,"broker_project_set_failed");
  }
  metadata=project_metadata(fd);
  require(metadata.fsx_projid==project&&(metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"broker_project_conflict");
  if(create) {
    require(info.st_uid==0||(info.st_uid==uid&&info.st_gid==gid),"broker_directory_owner_conflict");
    require(fchown(fd,uid,gid)==0&&fsync(fd)==0&&fsync(parent)==0,"broker_directory_persistence_failed");
  } else require(info.st_uid==uid&&info.st_gid==gid,"broker_directory_owner_conflict");
  return fd;
}
static int hex_name(const char *name,size_t length) {
  if(strlen(name)!=length) return 0;
  for(size_t i=0;i<length;i++) if(!((name[i]>='0'&&name[i]<='9')||(name[i]>='a'&&name[i]<='f'))) return 0;
  return 1;
}
static int manifest_name(const char *name) {
  if(strlen(name)!=41||strcmp(name+36,".json")) return 0;
  for(int i=0;i<36;i++) if((i==8||i==13||i==18||i==23)?name[i]!='-':!((name[i]>='0'&&name[i]<='9')||(name[i]>='a'&&name[i]<='f'))) return 0;
  return 1;
}
static void candidate_directory(int fd,unsigned int project) {
  struct stat info;struct fsxattr metadata=project_metadata(fd);
  require(fstat(fd,&info)==0&&info.st_uid==0&&(info.st_mode&07777)==0700&&metadata.fsx_projid==project&&
    (metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"candidate_directory_project_conflict");
}
static unsigned int candidate_files(int parent,dev_t device,unsigned int project,int objects) {
  DIR *directory=fdopendir(dup(parent));require(directory!=NULL,"candidate_directory_unavailable");
  struct dirent *entry;unsigned int count=0;
  errno=0;
  while((entry=readdir(directory))) {
    const char *name=entry->d_name;
    if(!strcmp(name,".")||!strcmp(name,"..")||(!objects&&!strcmp(name,"objects"))) continue;
    require((objects?hex_name(name,64):manifest_name(name))&&++count<=1000000,"candidate_name_conflict");
    int fd=openat(parent,name,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);struct stat info;
    require(fd>=0&&fstat(fd,&info)==0&&S_ISREG(info.st_mode)&&info.st_dev==device&&info.st_uid==0&&info.st_nlink==1&&
      (info.st_mode&07777)==0400&&project_metadata(fd).fsx_projid==project,"candidate_file_project_conflict");
    require(close(fd)==0,"candidate_file_close_failed");errno=0;
  }
  require(errno==0&&closedir(directory)==0,"candidate_directory_unavailable");return count;
}
static void require_reserved_backing(int pool,const char *backing,const char *loop,uintmax_t bytes) {
  struct stat root,file,block;require(fstat(pool,&root)==0,"pool_unavailable");
  int source=open(backing,O_RDONLY|O_NOFOLLOW|O_CLOEXEC),device=open(loop,O_RDONLY|O_NOFOLLOW|O_CLOEXEC|O_NONBLOCK);
  require(source>=0&&device>=0&&fstat(source,&file)==0&&fstat(device,&block)==0,"backing_unavailable");
  require(S_ISREG(file.st_mode)&&file.st_uid==0&&file.st_nlink==1&&(file.st_mode&0777)==0600&&(uintmax_t)file.st_size==bytes&&
    S_ISBLK(block.st_mode)&&major(block.st_rdev)==7&&block.st_rdev==root.st_dev,"backing_identity_conflict");
  struct loop_info64 association={0};require(ioctl(device,LOOP_GET_STATUS64,&association)==0,"loop_identity_unavailable");
  require(association.lo_device==(uintmax_t)file.st_dev&&association.lo_inode==(uintmax_t)file.st_ino&&association.lo_offset==0&&association.lo_sizelimit==0&&!(association.lo_flags&LO_FLAGS_READ_ONLY),"loop_identity_conflict");
  char queue_path[128],value[32];int length=snprintf(queue_path,sizeof(queue_path),"/sys/dev/block/%u:%u/queue/discard_max_bytes",major(block.st_rdev),minor(block.st_rdev));
  require(length>0&&(size_t)length<sizeof(queue_path),"loop_queue_path_failed");
  int queue=open(queue_path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);require(queue>=0,"loop_queue_unavailable");
  ssize_t count=read(queue,value,sizeof(value)-1);require(count>0&&(size_t)count<sizeof(value)-1,"loop_queue_unavailable");close(queue);
  if(value[count-1]=='\n') { count--; }
  value[count]='\0';require(number(value,0,UINTMAX_MAX)==0,"loop_discard_enabled");
  size_t size=sizeof(struct fiemap)+128*sizeof(struct fiemap_extent);struct fiemap *map=calloc(1,size);require(map!=NULL,"backing_map_unavailable");
  uintmax_t covered=0;unsigned int pages=0;
  while(covered<bytes) {
    require(++pages<100000,"backing_too_fragmented");memset(map,0,size);map->fm_start=covered;map->fm_length=bytes-covered;map->fm_extent_count=128;map->fm_flags=FIEMAP_FLAG_SYNC;
    require(ioctl(source,FS_IOC_FIEMAP,map)==0&&map->fm_mapped_extents>0,"backing_has_holes");
    for(unsigned int i=0;i<map->fm_mapped_extents&&covered<bytes;i++) {
      struct fiemap_extent *extent=&map->fm_extents[i];uintmax_t end=extent->fe_logical+extent->fe_length;
      require(extent->fe_logical<=covered&&end>covered&&end>=extent->fe_logical&&extent->fe_physical>0&&
        !(extent->fe_flags&(FIEMAP_EXTENT_UNKNOWN|FIEMAP_EXTENT_DELALLOC|FIEMAP_EXTENT_ENCODED|FIEMAP_EXTENT_NOT_ALIGNED|FIEMAP_EXTENT_DATA_INLINE|FIEMAP_EXTENT_DATA_TAIL|FIEMAP_EXTENT_SHARED)),"backing_not_reserved");
      covered=end<bytes?end:bytes;
    }
  }
  free(map);close(source);close(device);
}
static void root_file(const char *path,int executable,int private) {
  require(path[0]=='/',"absolute_program_path_required");int fd=open(path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);struct stat metadata;
  require(fd>=0&&fstat(fd,&metadata)==0&&S_ISREG(metadata.st_mode)&&metadata.st_uid==0&&metadata.st_nlink==1&&!(metadata.st_mode&0022)&&
    (!executable||(metadata.st_mode&0100))&&(!private||!(metadata.st_mode&0077)),"unsafe_program_or_configuration");close(fd);
}
static void serve(int argc,char **argv) {
  require(argc==6&&argv[2][0]=='/',"invalid_service_arguments");
  int pool=open(argv[2],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat root;struct statfs fs;
  require(pool>=0&&fstat(pool,&root)==0&&fstatfs(pool,&fs)==0&&root.st_uid==0&&(root.st_mode&07777)==0711&&root.st_ino==2&&fs.f_type==EXT4_SUPER_MAGIC,"unsafe_pool_lock");
  require(!(fs.f_flags&ST_RDONLY)&&(fs.f_flags&(ST_NODEV|ST_NOSUID))==(ST_NODEV|ST_NOSUID),"unsafe_pool_mount_flags");
  require(flock(pool,LOCK_EX|LOCK_NB)==0,"allocator_already_running");
  root_file(argv[3],1,0);root_file(argv[4],0,0);root_file(argv[5],0,1);
  require(fcntl(pool,F_SETFD,0)==0,"pool_lock_inheritance_failed");
  char descriptor[32];require(snprintf(descriptor,sizeof(descriptor),"%d",pool)>0,"pool_descriptor_failed");
  require(clearenv()==0&&setenv("PATH","/usr/sbin:/usr/bin:/sbin:/bin",1)==0&&setenv("LANG","C.UTF-8",1)==0&&setenv("CREW_WORKSPACE_POOL_FD",descriptor,1)==0,"service_environment_failed");
  char *arguments[]={argv[3],argv[4],"--config",argv[5],NULL};execv(argv[3],arguments);require(0,"service_exec_failed");
}
int main(int argc,char **argv) {
  require(getuid()==0&&geteuid()==0,"root_allocator_required");
  if(argc>=2&&!strcmp(argv[1],"serve")) { serve(argc,argv);return 1; }
  require(argc>=4&&argv[2][0]=='/',"invalid_arguments");
  uintmax_t expected=number(argv[3],1,UINTMAX_MAX);
  int pool=open(argv[2],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  struct stat root;struct statfs fs;
  require(pool>=0&&fstat(pool,&root)==0&&fstatfs(pool,&fs)==0,"pool_unavailable");
  require((uintmax_t)root.st_dev==expected&&root.st_uid==0&&(root.st_mode&07777)==0711&&root.st_ino==2&&fs.f_type==EXT4_SUPER_MAGIC,"pool_identity_mismatch");
  require(!(fs.f_flags&ST_RDONLY)&&(fs.f_flags&(ST_NODEV|ST_NOSUID))==(ST_NODEV|ST_NOSUID),"unsafe_pool_mount_flags");
  struct dqinfo info={0};require(syscall(SYS_quotactl_fd,pool,QCMD(Q_GETINFO,PRJQUOTA),0,&info)==0,"project_quotas_not_enabled");
  struct fsxattr pool_project=project_metadata(pool);require(pool_project.fsx_projid==0,"pool_is_not_exclusive");
  if(!strcmp(argv[1],"backing")) {
    require(argc==7,"invalid_arguments");uintmax_t bytes=number(argv[6],UINT64_C(256)*1024*1024,UINT64_C(1024)*1024*1024*1024);
    require_reserved_backing(pool,argv[4],argv[5],bytes);printf("{\"backingFullyReserved\":true,\"discardDisabled\":true,\"bytes\":%ju}\n",bytes);
  } else if(!strcmp(argv[1],"inspect")) {
    require(argc==4,"invalid_arguments");
    printf("{\"device\":%ju,\"rootInode\":%ju,\"projectQuotas\":true,\"availableBytes\":%ju,\"freeInodes\":%ju,\"totalInodes\":%ju}\n",
      (uintmax_t)root.st_dev,(uintmax_t)root.st_ino,(uintmax_t)fs.f_bavail*(uintmax_t)fs.f_bsize,(uintmax_t)fs.f_ffree,(uintmax_t)fs.f_files);
  } else if(!strcmp(argv[1],"usage")) {
    require(argc==5,"invalid_arguments");unsigned int id=(unsigned int)number(argv[4],1,INT_MAX);int exists=0;
    struct dqblk current=quota(pool,id,&exists);print_quota(id,current,exists);
  } else if(!strcmp(argv[1],"verify-candidates")) {
    require(argc==6,"invalid_arguments");uuid(argv[4]);unsigned int project=(unsigned int)number(argv[5],1,INT_MAX);
    int job=open_directory_at(pool,argv[4],root.st_dev);
    require(project_metadata(job).fsx_projid==project,"candidate_job_project_conflict");
    int candidates=open_directory_at(job,"candidates",root.st_dev),objects=open_directory_at(candidates,"objects",root.st_dev);
    candidate_directory(candidates,project);candidate_directory(objects,project);
    unsigned int manifests=candidate_files(candidates,root.st_dev,project,0),blobs=candidate_files(objects,root.st_dev,project,1);
    require(close(objects)==0&&close(candidates)==0&&close(job)==0,"candidate_directory_close_failed");
    printf("{\"projectId\":%u,\"projectQuota\":true,\"manifests\":%u,\"blobs\":%u}\n",project,manifests,blobs);
  } else if(!strcmp(argv[1],"prepare-broker")||!strcmp(argv[1],"verify-broker")) {
    require(argc==8,"invalid_arguments");uuid(argv[4]);unsigned int project=(unsigned int)number(argv[5],1000000,INT_MAX);
    uid_t uid=(uid_t)number(argv[6],1000,60000);gid_t gid=(gid_t)number(argv[7],1000,60000);int create=!strcmp(argv[1],"prepare-broker");
    int exists=0;struct dqblk current=quota(pool,project,&exists);
    require(exists&&current.dqb_bhardlimit&&!current.dqb_bsoftlimit&&current.dqb_ihardlimit&&!current.dqb_isoftlimit,"broker_quota_unproven");
    if(create) require(mkdirat(pool,".brokers",0700)==0||errno==EEXIST,"broker_pool_unavailable");
    int base=open_directory_at(pool,".brokers",root.st_dev);struct stat info;
    require(fstat(base,&info)==0&&info.st_uid==0&&info.st_gid==0&&(info.st_mode&07777)==0700&&project_metadata(base).fsx_projid==0,"broker_pool_conflict");
    int job=broker_directory(base,argv[4],root.st_dev,project,0,0,create);
    const char *names[]={"work","home","tmp","output"};
    for(size_t i=0;i<4;i++) { int child=broker_directory(job,names[i],root.st_dev,project,uid,gid,create);close(child); }
    require(fstat(job,&info)==0&&fsync(job)==0&&fsync(base)==0&&fsync(pool)==0,"broker_directory_persistence_failed");
    unsigned long long inode=(unsigned long long)info.st_ino;close(job);close(base);
    printf("{\"projectId\":%u,\"exists\":true,\"spaceBytes\":%ju,\"inodes\":%ju,\"hardBytes\":%ju,\"hardInodes\":%ju,\"rootInode\":\"%llu\"}\n",project,
      (uintmax_t)current.dqb_curspace,(uintmax_t)current.dqb_curinodes,(uintmax_t)current.dqb_bhardlimit*1024,(uintmax_t)current.dqb_ihardlimit,inode);
  } else if(!strcmp(argv[1],"prepare")||!strcmp(argv[1],"verify")) {
    require(argc==12,"invalid_arguments");uuid(argv[4]);unsigned int id=(unsigned int)number(argv[5],1,INT_MAX);
    uintmax_t bytes=number(argv[6],1048576,UINT64_C(5)*1024*1024*1024),inodes=number(argv[7],8,1000000);
    require(bytes%4096==0,"unaligned_quota_limit");
    uid_t execution_uid=(uid_t)number(argv[8],1000,60000),write_uid=(uid_t)number(argv[10],65536,UINT_MAX-1);
    gid_t execution_gid=(gid_t)number(argv[9],1000,60000),write_gid=(gid_t)number(argv[11],65536,UINT_MAX-1);
    int exists=0;struct dqblk current=quota(pool,id,&exists);
    if(!strcmp(argv[1],"verify")) {
      require(exists&&current.dqb_bhardlimit==bytes/1024&&!current.dqb_bsoftlimit&&current.dqb_ihardlimit==inodes&&!current.dqb_isoftlimit,"quota_readback_mismatch");
      int job=open_directory_at(pool,argv[4],root.st_dev);struct stat job_info;struct fsxattr metadata=project_metadata(job);
      require(fstat(job,&job_info)==0&&job_info.st_uid==execution_uid&&job_info.st_gid==execution_gid&&(job_info.st_mode&07777)==0700&&metadata.fsx_projid==id&&(metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"job_identity_conflict");
      const char *names[]={"workspace","home","cache"};
      for(size_t i=0;i<3;i++) {
        int child=open_directory_at(job,names[i],root.st_dev);struct stat child_info;metadata=project_metadata(child);
        /* Repository-owned mount roots may legitimately change permissions.
         * The execution-owned, unmounted job parent remains private (0700). */
        require(fstat(child,&child_info)==0&&child_info.st_uid==write_uid&&child_info.st_gid==write_gid&&metadata.fsx_projid==id&&(metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"writable_identity_conflict");close(child);
      }
      close(job);print_quota(id,current,exists);close(pool);return 0;
    }
    require((!exists||(!current.dqb_bhardlimit&&!current.dqb_bsoftlimit&&!current.dqb_ihardlimit&&!current.dqb_isoftlimit&&!current.dqb_curspace&&!current.dqb_curinodes))||
      (current.dqb_bhardlimit==bytes/1024&&!current.dqb_bsoftlimit&&current.dqb_ihardlimit==inodes&&!current.dqb_isoftlimit),"quota_identity_conflict");
    struct dqblk limit={.dqb_bhardlimit=bytes/1024,.dqb_bsoftlimit=0,.dqb_ihardlimit=inodes,.dqb_isoftlimit=0,.dqb_valid=QIF_BLIMITS|QIF_ILIMITS};
    require(syscall(SYS_quotactl_fd,pool,QCMD(Q_SETQUOTA,PRJQUOTA),(int)id,&limit)==0,"quota_set_failed");
    require(mkdirat(pool,argv[4],0700)==0||errno==EEXIST,"job_directory_unavailable");
    int job=open_directory_at(pool,argv[4],root.st_dev);struct stat job_info;
    require(fstat(job,&job_info)==0&&(job_info.st_uid==0||job_info.st_uid==execution_uid)&&!(job_info.st_mode&0077),"job_ownership_conflict");
    struct fsxattr job_project=project_metadata(job);
    if(job_project.fsx_projid!=id) {
      require(job_project.fsx_projid==0&&job_info.st_uid==0,"job_project_conflict");require_empty(job);
      job_project.fsx_projid=id;job_project.fsx_xflags|=FS_XFLAG_PROJINHERIT;
      require(ioctl(job,FS_IOC_FSSETXATTR,&job_project)==0,"job_project_set_failed");
    }
    require((project_metadata(job).fsx_xflags&FS_XFLAG_PROJINHERIT)!=0,"job_inheritance_absent");
    const char *children[]={"workspace","home","cache"};
    for(size_t i=0;i<3;i++) {
      require(mkdirat(job,children[i],0700)==0||errno==EEXIST,"writable_directory_unavailable");
      int child=open_directory_at(job,children[i],root.st_dev);struct stat child_info;struct fsxattr metadata=project_metadata(child);
      require(fstat(child,&child_info)==0&&(child_info.st_uid==0||child_info.st_uid==write_uid)&&metadata.fsx_projid==id&&(metadata.fsx_xflags&FS_XFLAG_PROJINHERIT),"writable_identity_conflict");
      require(fchown(child,write_uid,write_gid)==0&&fchmod(child,0700)==0&&fsync(child)==0,"writable_ownership_failed");close(child);
    }
    require(fchown(job,execution_uid,execution_gid)==0&&fchmod(job,0700)==0&&fsync(job)==0&&fsync(pool)==0,"job_persistence_failed");close(job);
    current=quota(pool,id,&exists);require(exists&&current.dqb_bhardlimit==bytes/1024&&current.dqb_ihardlimit==inodes,"quota_readback_mismatch");print_quota(id,current,exists);
  } else require(0,"unknown_operation");
  close(pool);return 0;
}
