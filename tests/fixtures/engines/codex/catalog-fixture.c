#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (getenv("BIRBCREW_NATIVE_CATALOG_BYTES")) return 10;
    if (argc > 1 && !strcmp(argv[1], "ordinary")) {
        if (fcntl(3, F_GETFD) != -1 || errno != EBADF) return 11;
        puts("ordinary-closed"); return 0;
    }
    int seals = fcntl(3, F_GET_SEALS);
    int required = F_SEAL_WRITE | F_SEAL_GROW | F_SEAL_SHRINK | F_SEAL_SEAL | 0x20;
    if (seals < 0 || (seals & required) != required) return 12;
    char bytes[100]; ssize_t n = read(3, bytes, sizeof(bytes));
    if (n != 19 || memcmp(bytes, "SEALED-CREW-POLICY!", 19)) return 13;
    if (write(3, "x", 1) != -1 || errno != EPERM) return 14;
    if (ftruncate(3, 1) != -1 || errno != EPERM) return 15;
    int fd = open("/proc/self/fd/3", O_RDONLY);
    if (fd < 0 || read(fd, bytes, sizeof(bytes)) != 19) return 16;
    puts("sealed-policy-exact"); return 0;
}
