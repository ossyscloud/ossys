#include <stdio.h>
#include "config.h"
int greet(void);
extern const char *generated;
int main(void) { printf("hello from C: greet %d, %s, version %s\n", greet(), generated, HELLO_VERSION); return 0; }
