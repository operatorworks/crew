#define main crew_resolver_unused_launcher_main
#include "../../native/job-broker-launch.c"
#undef main

/* Exercise the production resolver functions in an owned VM namespace. */
int main(void) {
  require(unshare(CLONE_NEWNS)==0&&mount(NULL,"/",NULL,MS_REC|MS_PRIVATE,NULL)==0,"resolver_probe_namespace_failed");
  char resolved[PATH_MAX];int file=public_resolver(resolved);struct stat source,visible;
  require(file>=0&&fstat(file,&source)==0,"resolver_probe_source_failed");
  require(mount("none","/run","tmpfs",MS_NOSUID|MS_NODEV|MS_NOEXEC,"size=1048576,mode=0755")==0,"resolver_probe_mask_failed");
  bind_public_resolver(file,resolved);
  require(stat(resolved,&visible)==0&&visible.st_dev==source.st_dev&&visible.st_ino==source.st_ino,"resolver_probe_identity_failed");
  errno=0;int writable=open(resolved,O_WRONLY);require(writable<0&&errno==EROFS,"resolver_probe_write_allowed");
  errno=0;require(access("/run/crew-resolver-hidden",F_OK)<0&&errno==ENOENT,"resolver_probe_runtime_exposed");
  puts("public resolver inode preserved read-only; runtime masked");return 0;
}
