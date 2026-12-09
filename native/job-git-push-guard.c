#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int hex(const char *value, size_t length) {
  if (!value || strlen(value) != length) return 0;
  for (size_t i = 0; i < length; i++)
    if (!((value[i] >= '0' && value[i] <= '9') || (value[i] >= 'a' && value[i] <= 'f'))) return 0;
  return 1;
}
static int job_id(const char *value) {
  if (!value || strlen(value) != 36) return 0;
  for (size_t i = 0; i < 36; i++) {
    if (i == 8 || i == 13 || i == 18 || i == 23) { if (value[i] != '-') return 0; }
    else if (!((value[i] >= '0' && value[i] <= '9') || (value[i] >= 'a' && value[i] <= 'f'))) return 0;
  }
  return 1;
}
static int nonzero(const char *value) {
  for (; *value; value++) if (*value != '0') return 1;
  return 0;
}
static int refused(void) { fputs("broker_push_precondition_refused\n", stderr); return 65; }

/* A broker-owned pre-push hook. Expected facts come only from the trusted
 * worker's prepared plan. It starts no subprocess and reads only those facts
 * and stdin, validating the advertised old ref before Git sends the update. */
int main(int argc, char **argv) {
  const char *job = getenv("CREW_GIT_PUSH_JOB_ID"), *remote = getenv("CREW_GIT_PUSH_REMOTE");
  const char *old = getenv("CREW_GIT_PUSH_OLD"), *target = getenv("CREW_GIT_PUSH_TARGET");
  if (argc != 3 || !job_id(job) || !remote || !*remote || strlen(remote) > 2048 || !target) return refused();
  size_t length = strlen(target);
  if ((length != 40 && length != 64) || !hex(target,length) || !nonzero(target) || !hex(old,length) ||
      strcmp(argv[1],remote) || strcmp(argv[2],remote)) return refused();
  char expected[512], line[512];
  int size = snprintf(expected,sizeof(expected),"%s %s refs/heads/codex/crew-%s %s\n",target,target,job,old);
  if (size < 0 || (size_t)size >= sizeof(expected)) return refused();
  unsigned int updates = 0;
  while (fgets(line,sizeof(line),stdin)) {
    if (++updates != 1 || strcmp(line,expected)) return refused();
  }
  if (ferror(stdin) || (!updates && strcmp(old,target))) return refused();
  return 0;
}
