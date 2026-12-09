#define _GNU_SOURCE
#include <errno.h>
#include <linux/landlock.h>
#include <stdio.h>
#include <sys/syscall.h>
#include <unistd.h>
int main(void) {
    long abi = syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 3) { fprintf(stderr,"Landlock ABI unavailable or below Pi requirement: abi=%ld errno=%d\n",abi,errno); return 1; }
    printf("{\"landlockAbi\":%ld,\"minimumPiAbi\":3}\n",abi);
    return 0;
}
