#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <grp.h>
#include <limits.h>
#include <linux/capability.h>
#include <linux/magic.h>
#include <poll.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/prctl.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/timerfd.h>
#include <sys/vfs.h>
#include <sys/wait.h>
#include <unistd.h>
#include <time.h>

static void require(int ok,const char *code) {
  if(!ok) { fprintf(stderr,"{\"code\":\"%s\",\"errno\":%d}\n",code,errno);exit(71); }
}
static unsigned int identity(const char *value) {
  require(value&&*value,"invalid_broker_identity");
  for(const char *p=value;*p;p++) require(*p>='0'&&*p<='9',"invalid_broker_identity");
  char *end=NULL;errno=0;unsigned long number=strtoul(value,&end,10);
  require(!errno&&end&&!*end&&number>=1000&&number<=60000,"invalid_broker_identity");return (unsigned int)number;
}
static void uuid(const char *value) {
  require(strlen(value)==36,"invalid_attempt");
  for(int i=0;i<36;i++) require((i==8||i==13||i==18||i==23)?value[i]=='-':
    ((value[i]>='0'&&value[i]<='9')||(value[i]>='a'&&value[i]<='f')),"invalid_attempt");
}
static void nonce(const char *value) {
  require(strlen(value)==64,"invalid_gate");
  for(int i=0;i<64;i++) require((value[i]>='0'&&value[i]<='9')||(value[i]>='a'&&value[i]<='f'),"invalid_gate");
}
#include "job-broker-path.h"
#include "../packaging/coding-tools/quota-guard.h"
#include "job-broker-views.h"
static void limit(int scope,const char *name,const char *value) {
  int file=openat(scope,name,O_WRONLY|O_NOFOLLOW|O_CLOEXEC);size_t length=strlen(value);
  require(file>=0&&write(file,value,length)==(ssize_t)length&&close(file)==0,"broker_resource_limit_failed");
}
static void resource_limits(int scope) {
  int score=open("/proc/self/oom_score_adj",O_WRONLY|O_NOFOLLOW|O_CLOEXEC);
  require(score>=0&&write(score,"0",1)==1&&close(score)==0,"broker_oom_policy_failed");
  limit(scope,"memory.max","536870912");limit(scope,"memory.swap.max","0");limit(scope,"memory.oom.group","1");
  limit(scope,"pids.max","128");limit(scope,"cpu.max","100000 100000");
}
static void attach(int scope) {
  int file=openat(scope,"cgroup.procs",O_WRONLY|O_NOFOLLOW|O_CLOEXEC);char text[32];
  int count=snprintf(text,sizeof(text),"%ld\n",(long)getpid());
  require(file>=0&&count>0&&write(file,text,(size_t)count)==count&&close(file)==0,"broker_scope_attach_failed");
}
static void protected_cgroup_ancestors(const char *path) {
  char copy[PATH_MAX];require(strlen(path)<sizeof(copy),"unsafe_broker_cgroup_ancestor");strcpy(copy,path);
  for(;;) {
    int directory=open(copy,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);struct stat info;
    require(directory>=0&&fstat(directory,&info)==0&&info.st_uid==0&&!(info.st_mode&0022),"unsafe_broker_cgroup_ancestor");
    int file=openat(directory,"cgroup.procs",O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
    require(file>=0&&fstat(file,&info)==0&&info.st_uid==0&&!(info.st_mode&0022),"unsafe_broker_cgroup_ancestor");
    close(file);close(directory);
    if(!strcmp(copy,"/sys/fs/cgroup")) break;
    char *slash=strrchr(copy,'/');require(slash&&slash>copy,"unsafe_broker_cgroup_ancestor");*slash='\0';
  }
}
static void private_mounts(void) {
  FILE *mounts=fopen("/proc/self/mountinfo","r");require(mounts!=NULL,"broker_mounts_unavailable");
  char line[16384],point[PATH_MAX];unsigned int cgroups=0,procs=0;
  while(fgets(line,sizeof(line),mounts)) {
    require(strchr(line,'\n')!=NULL,"broker_mount_record_too_large");
    require(sscanf(line,"%*s %*s %*s %*s %4095s",point)==1,"broker_mount_record_invalid");
    if(strstr(line," - cgroup2 ")) { require(!strcmp(point,"/sys/fs/cgroup"),"broker_cgroup_alias");cgroups++; }
    if(strstr(line," - proc ")) { require(!strcmp(point,"/proc")||!strncmp(point,"/proc/",6),"broker_proc_alias");procs++; }
  }
  require(!ferror(mounts)&&fclose(mounts)==0&&cgroups==1&&procs>0,"broker_mounts_unavailable");
  require(unshare(CLONE_NEWNS)==0&&mount(NULL,"/",NULL,MS_REC|MS_PRIVATE,NULL)==0,"broker_mount_namespace_failed");
  require(umount2("/sys/fs/cgroup",MNT_DETACH)==0&&
    mount("none","/sys/fs/cgroup","cgroup2",MS_RDONLY|MS_NOSUID|MS_NODEV|MS_NOEXEC,NULL)==0,"broker_cgroup_readonly_failed");
  require(umount2("/proc",MNT_DETACH)==0&&mount("proc","/proc","proc",MS_NOSUID|MS_NODEV|MS_NOEXEC,"hidepid=2")==0,"broker_private_proc_failed");
}
static void drop_identity(uid_t uid,gid_t gid) {
  for(unsigned int capability=0;capability<64;capability++) {
    errno=0;int present=prctl(PR_CAPBSET_READ,capability,0,0,0);
    if(present<0&&errno==EINVAL) break;
    require(present>=0&&prctl(PR_CAPBSET_DROP,capability,0,0,0)==0,"broker_capability_drop_failed");
  }
  require(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)==0&&setgroups(0,NULL)==0&&setresgid(gid,gid,gid)==0&&setresuid(uid,uid,uid)==0,"broker_identity_drop_failed");
  struct __user_cap_header_struct header={.version=_LINUX_CAPABILITY_VERSION_3,.pid=0};struct __user_cap_data_struct data[2]={{0}};
  require(syscall(SYS_capset,&header,data)==0&&prctl(PR_CAP_AMBIENT,PR_CAP_AMBIENT_CLEAR_ALL,0,0,0)==0&&
    prctl(PR_SET_PDEATHSIG,SIGKILL,0,0,0)==0&&prctl(PR_SET_DUMPABLE,0,0,0,0)==0,"broker_privilege_drop_failed");
}
static void gate_timeout(int signal_number) { (void)signal_number;_exit(76); }
static void wait_gate(const char *token) {
  require(signal(SIGALRM,gate_timeout)!=SIG_ERR,"broker_gate_alarm_failed");alarm(30);
  for(int i=0;i<65;i++) {
    char value=0;ssize_t count;
    do { count=read(STDIN_FILENO,&value,1); } while(count<0&&errno==EINTR);
    require(count==1&&value==(i==64?'\n':token[i]),"broker_gate_refused");
  }
  alarm(0);
}
static int deadline_event(int event,int timer,int child) {
  struct pollfd watches[2]={{.fd=event,.events=POLLIN},{.fd=timer,.events=POLLIN}};
  int status;
  do { status=poll(watches,2,-1); } while(status<0&&errno==EINTR);
  require(status>0&&!(watches[0].revents&(POLLERR|POLLNVAL))&&!(watches[1].revents&(POLLERR|POLLNVAL)),"broker_deadline_wait_failed");
  if(watches[1].revents&POLLIN) {
    require(syscall(SYS_pidfd_send_signal,child,SIGKILL,NULL,0)==0||errno==ESRCH,"broker_deadline_kill_failed");return 0;
  }
  require(watches[0].revents&(POLLIN|POLLHUP),"broker_deadline_wait_failed");return 1;
}
static void parent_alive(int descriptor) {
  struct pollfd watch={.fd=descriptor,.events=POLLIN};
  require(poll(&watch,1,0)==0,"broker_parent_lost");
}
int main(int argc,char **argv) {
  require(getuid()==0&&geteuid()==0,"root_broker_required");
  require(argc==13,"invalid_broker_launch_arguments");
  pid_t parent=(pid_t)view_number(argv[12],2,4194304);
  require(prctl(PR_SET_PDEATHSIG,SIGKILL,0,0,0)==0&&getppid()==parent,"broker_parent_lost");
  uuid(argv[2]);nonce(argv[7]);uid_t uid=(uid_t)identity(argv[3]);gid_t gid=(gid_t)identity(argv[4]);
  protected_path(argv[5],1);protected_path(argv[6],0);
  require(syscall(SYS_close_range,3u,~0u,0)==0,"broker_inherited_descriptor_close_failed");
  char resolved[PATH_MAX],name[64];struct stat info;struct statfs filesystem;
  require(!strncmp(argv[1],"/sys/fs/cgroup/",15)&&realpath(argv[1],resolved)&&!strcmp(argv[1],resolved),"unsafe_broker_cgroup_root");
  int root=open(argv[1],O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  require(root>=0&&fstat(root,&info)==0&&fstatfs(root,&filesystem)==0&&filesystem.f_type==CGROUP2_SUPER_MAGIC&&info.st_uid==0&&
    (info.st_mode&07777)==0700,"unsafe_broker_cgroup_root");
  protected_cgroup_ancestors(argv[1]);
  require(snprintf(name,sizeof(name),"crew-attempt-%s",argv[2])>0&&mkdirat(root,name,0700)==0,"broker_attempt_already_exists");
  int scope=openat(root,name,O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  require(scope>=0&&fstat(scope,&info)==0&&info.st_uid==0&&(info.st_mode&07777)==0700,"unsafe_broker_scope");
  unsigned long long inode=(unsigned long long)info.st_ino;resource_limits(scope);attach(scope);close(scope);close(root);
  struct broker_views views=prepare_views(argv[8],argv[9],argv[10],argv[11],argv[2],uid,gid);
  int parent_watch=(int)syscall(SYS_pidfd_open,getpid(),0);require(parent_watch>=3,"broker_parent_watch_failed");
  // Only the forked child enters the new PID namespace. Its private /proc hides
  // same-UID processes outside this scope, including their writable cgroup views.
  require(unshare(CLONE_NEWPID)==0,"broker_pid_namespace_failed");
  int ready[2];require(pipe2(ready,O_CLOEXEC)==0,"broker_ready_pipe_failed");
  pid_t child=fork();require(child>=0,"broker_fork_failed");
  if(!child) {
    close(ready[0]);require(prctl(PR_SET_PDEATHSIG,SIGKILL,0,0,0)==0,"broker_parent_watch_failed");parent_alive(parent_watch);
    private_mounts();private_views(&views,argv[8],argv[2],uid,gid);umask(0077);drop_identity(uid,gid);
    // setresuid clears PDEATHSIG; drop_identity rearms it. The retained pidfd
    // closes the race if the supervisor died during that identity change.
    parent_alive(parent_watch);require(close(parent_watch)==0,"broker_parent_watch_close_failed");
    require(install_job_quota_guard()==0,"broker_quota_guard_failed");
    require(write(ready[1],"R",1)==1&&close(ready[1])==0,"broker_ready_write_failed");
    require(syscall(SYS_close_range,3u,~0u,0)==0,"broker_descriptor_close_failed");
    wait_gate(argv[7]);
    require(clearenv()==0&&setenv("PATH","/usr/bin:/bin",1)==0&&setenv("LANG","C.UTF-8",1)==0&&setenv("TZ","UTC",1)==0&&
      setenv("NODE_OPTIONS","",1)==0&&setenv("NODE_PATH","",1)==0&&setenv("HOME","/run/crew-worker/home",1)==0&&
      setenv("TMPDIR","/run/crew-worker/tmp",1)==0&&setenv("XDG_CACHE_HOME","/run/crew-worker/home/.cache",1)==0,"broker_environment_failed");
    char *arguments[]={argv[5],"--disable-sigusr1","--use-system-ca",argv[6],NULL};execv(argv[5],arguments);require(0,"broker_worker_exec_failed");
  }
  require(close(parent_watch)==0,"broker_parent_watch_close_failed");
  for(int i=0;i<4;i++) close(views.files[i]);
  int child_handle=(int)syscall(SYS_pidfd_open,child,0),timer=timerfd_create(CLOCK_MONOTONIC,TFD_CLOEXEC|TFD_NONBLOCK);
  struct timespec now;require(child_handle>=0&&timer>=0&&clock_gettime(CLOCK_MONOTONIC,&now)==0,"broker_deadline_unavailable");
  struct itimerspec deadline={.it_value={.tv_sec=now.tv_sec+150,.tv_nsec=now.tv_nsec}};
  require(timerfd_settime(timer,TFD_TIMER_ABSTIME,&deadline,NULL)==0,"broker_deadline_unavailable");
  unsigned long long deadline_ns=(unsigned long long)deadline.it_value.tv_sec*1000000000ULL+(unsigned long long)deadline.it_value.tv_nsec;
  close(ready[1]);char value=0;ssize_t count;
  int timed_out=!deadline_event(ready[0],timer,child_handle);count=0;
  if(!timed_out) do { count=read(ready[0],&value,1); } while(count<0&&errno==EINTR);
  close(ready[0]);
  if(count==1&&value=='R') {
    printf("{\"kind\":\"broker_ready\",\"resourceProfile\":\"publication_v1\",\"quotaGuard\":\"fileattr_v1\",\"parentGuard\":\"pdeath_pidfd_v1\",\"attemptId\":\"%s\",\"nonce\":\"%s\",\"pid\":%ld,\"childPid\":%ld,\"cgroupInode\":\"%llu\",\"deadlineFd\":%d,\"deadlineNs\":\"%llu\","
      "\"views\":{\"layout\":\"private_quota_v1\",\"mode\":\"%s\",\"device\":\"%llu\",\"projectId\":%u,\"hardBytes\":%llu,\"hardInodes\":%llu,\"rootInode\":\"%llu\",\"workInode\":\"%llu\",\"homeInode\":\"%llu\",\"tmpInode\":\"%llu\",\"outputInode\":\"%llu\"}}\n",
      argv[2],argv[7],(long)getpid(),(long)child,inode,timer,deadline_ns,argv[11],views.device,views.project,views.hard_bytes,views.hard_inodes,views.root_inode,views.inodes[0],views.inodes[1],views.inodes[2],views.inodes[3]);
    require(fflush(stdout)==0,"broker_ready_publish_failed");
  }
  if(!timed_out) timed_out=!deadline_event(child_handle,timer,child_handle);
  int status=0;pid_t waited;
  do { waited=waitpid(child,&status,0); } while(waited<0&&errno==EINTR);
  require(waited==child,"broker_child_wait_failed");
  require(close(child_handle)==0&&close(timer)==0,"broker_deadline_close_failed");
  if(timed_out) return 124;
  if(WIFEXITED(status)) return WEXITSTATUS(status);
  if(WIFSIGNALED(status)) return 128+WTERMSIG(status);
  return 72;
}
