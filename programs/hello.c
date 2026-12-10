/* hello: the first program run on OSSys. Uses stdio, so it exercises fd_write and friends. */
#include <stdio.h>

int main(int argc, char **argv) {
    printf("Hello from OSSys!\n");
    for (int i = 1; i < argc; i++) printf("  arg %d: %s\n", i, argv[i]);
    return 0;
}
