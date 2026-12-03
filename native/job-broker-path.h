#ifndef CREW_JOB_BROKER_PATH_H
#define CREW_JOB_BROKER_PATH_H
/* Included after the launcher's fail-closed require() and Linux headers. */
static void protected_ancestors(const char *path,const char *code) {
  char copy[PATH_MAX];struct stat info;
  require(strlen(path)<sizeof(copy),code);strcpy(copy,path);
  for(;;) {
    require(lstat(copy,&info)==0&&S_ISDIR(info.st_mode)&&info.st_uid==0&&!(info.st_mode&0022),code);
    if(!strcmp(copy,"/")) break;
    char *slash=strrchr(copy,'/');require(slash!=NULL,code);
    if(slash==copy) copy[1]='\0';else *slash='\0';
  }
}
static void protected_path(const char *path,int program) {
  char resolved[PATH_MAX],copy[PATH_MAX];struct stat info;
  require(path[0]=='/'&&realpath(path,resolved)&&!strcmp(path,resolved)&&strlen(path)<sizeof(copy),"unsafe_broker_program");
  int file=open(path,O_RDONLY|O_NOFOLLOW|O_CLOEXEC);
  require(file>=0&&fstat(file,&info)==0&&S_ISREG(info.st_mode)&&info.st_uid==0&&info.st_nlink==1&&!(info.st_mode&0022)&&
    (!program||(info.st_mode&0100)),"unsafe_broker_program");close(file);
  strcpy(copy,path);char *slash=strrchr(copy,'/');require(slash!=NULL,"unsafe_broker_program_parent");
  if(slash==copy) copy[1]='\0';else *slash='\0';
  protected_ancestors(copy,"unsafe_broker_program_parent");
}
#endif
