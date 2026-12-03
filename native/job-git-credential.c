#define _POSIX_C_SOURCE 200809L
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int refused(void) { fputs("broker_git_credential_refused\n",stderr); return 65; }
static int line(char *buffer,size_t capacity) {
  size_t length = 0; int value;
  while ((value = getchar()) != EOF) {
    if (!value || value == '\r' || length + 1 >= capacity) return -1;
    if (value == '\n') { buffer[length] = 0; return 1; }
    buffer[length++] = (char)value;
  }
  buffer[length] = 0; return ferror(stdin) ? -1 : length ? 1 : 0;
}
static int repository(const char *value) {
  if (!value || strlen(value) > 201) return 0;
  unsigned int parts = 0; size_t start = 0, length = strlen(value);
  for (size_t i = 0; i <= length; i++) {
    if (!value[i] || value[i] == '/') {
      size_t size = i - start;
      if (!size || size > 100 || (size == 1 && value[start] == '.') || (size == 2 && value[start] == '.' && value[start + 1] == '.')) return 0;
      parts++; start = i + 1;
    } else if (!((value[i] >= 'a' && value[i] <= 'z') || (value[i] >= '0' && value[i] <= '9') || value[i] == '_' || value[i] == '.' || value[i] == '-')) return 0;
  }
  return parts == 2;
}
static int token(const char *value) {
  if (!value || strlen(value) < 20 || strlen(value) > 512) return 0;
  for (; *value; value++) if (!((*value >= 'a' && *value <= 'z') || (*value >= 'A' && *value <= 'Z') ||
      (*value >= '0' && *value <= '9') || *value == '_' || *value == '-')) return 0;
  return 1;
}

/* A credential helper for one already-authorized GitHub repository. The
 * broker supplies the selected token after its durable launch gate. Nothing
 * here discovers credentials, invokes a program, accesses disk, or caches. */
int main(int argc,char **argv) {
  if (argc != 2) return refused();
  if (!strcmp(argv[1],"capability")) { puts("version 0"); return 0; }
  int get = !strcmp(argv[1],"get");
  if (!get && strcmp(argv[1],"store") && strcmp(argv[1],"erase")) return refused();
  const char *scope = getenv("CREW_GIT_REPOSITORY");
  if (get && !repository(scope)) return refused();
  char expected[256], actual[4096]; unsigned int seen = 0, lines = 0; int status;
  if (get) snprintf(expected,sizeof(expected),"%s.git",scope);
  while ((status = line(actual,sizeof(actual))) > 0 && actual[0]) {
    if (++lines > 32) return refused();
    if (!get) continue;
    char *equals = strchr(actual,'='); if (!equals) return refused(); *equals++ = 0;
    unsigned int field = 0;
    if (!strcmp(actual,"protocol")) { field = 1; if (strcmp(equals,"https")) return refused(); }
    else if (!strcmp(actual,"host")) { field = 2; if (strcmp(equals,"github.com")) return refused(); }
    else if (!strcmp(actual,"path")) {
      field = 4;
      size_t length = strlen(equals);
      if (length && equals[length - 1] == '/') equals[length - 1] = 0;
      if (strcmp(equals,expected)) return refused();
    } else if (!strcmp(actual,"username")) { field = 8; if (strcmp(equals,"x-access-token")) return refused(); }
    else if (strcmp(actual,"wwwauth[]") && strcmp(actual,"capability[]")) return refused();
    if (field && (seen & field)) return refused();
    seen |= field;
  }
  if (status < 0) return refused();
  if (!get) return 0;
  if ((seen & 7) != 7) return refused();
  const char *secret = getenv("CREW_GIT_TOKEN"); if (!token(secret)) return refused();
  if (printf("username=x-access-token\npassword=%s\n\n",secret) < 0 || fflush(stdout)) return refused();
  return 0;
}
