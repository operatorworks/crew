#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>
int main(void) {
  if(getuid()!=2000||geteuid()!=2000||getppid()!=1) return 71;
  unsigned int started=0;int limited=0;alarm(15);
  for(unsigned int i=0;i<180;i++) {
    pid_t child=fork();
    if(child<0) { if(errno!=EAGAIN) return 72;limited=1;break; }
    if(!child) { alarm(15);for(;;) pause(); }
    started++;
  }
  if(!limited||printf("{\"started\":%u,\"limited\":true}\n",started)<0||fflush(stdout)) return 73;
  for(;;) pause();
}
