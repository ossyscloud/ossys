/* write: `write <file> <text...>` writes its arguments to a file, one per line.
   Here so there is a way to create a file before the shell and redirection exist. */
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc < 2) {
        fprintf(stderr, "Syntax: write <file> <text...>\n");
        return 2;
    }
    FILE *f = fopen(argv[1], "w");
    if (!f) {
        perror(argv[1]);
        return 1;
    }
    for (int i = 2; i < argc; i++) fprintf(f, "%s\n", argv[i]);
    return fclose(f) == 0 ? 0 : 1;
}
