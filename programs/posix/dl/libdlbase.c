/* A library another library needs (programs/posix/dl/libdltest.c is linked against it, so it is
   loaded first): built by scripts/build-programs.sh with `ossys-cc -dynamic -fPIC -shared`. */
int base_value = 100;

int base_triple(int x) { return 3 * x + base_value; }
