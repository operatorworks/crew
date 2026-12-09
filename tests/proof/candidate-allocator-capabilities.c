#define _GNU_SOURCE
#include <linux/capability.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <unistd.h>

int main(int argc,char **argv) {
  const char *enabled=getenv("CREW_CANDIDATE_ALLOCATOR_FIXTURE");
  if(getuid()!=0||geteuid()!=0||argc<2||argv[1][0]!='/'||!enabled||strcmp(enabled,"1")) return 71;
  FILE *file=fopen("/proc/sys/kernel/cap_last_cap","r");unsigned int maximum=0;
  if(!file||fscanf(file,"%u",&maximum)!=1||maximum>63||fclose(file)) return 72;
  for(unsigned int capability=0;capability<=maximum;capability++) {
    if(capability==CAP_CHOWN||capability==CAP_DAC_OVERRIDE||capability==CAP_FOWNER||capability==CAP_SYS_ADMIN) continue;
    if(prctl(PR_CAPBSET_DROP,capability,0,0,0)) return 73;
  }
  if(prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)) return 74;
  execv(argv[1],argv+1);return 75;
}
