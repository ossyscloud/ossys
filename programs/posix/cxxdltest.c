// build: -dynamic -pthread
/* cxxdltest: a C program with threads, as Python is, that loads a C++ library (libcxxdyn.so, from
   toolchains/ports/libcxx/test/libcxxdyn.cpp), which names libc++.so, the C++ runtime as a
   library, as what it needs: the loader loads that first, once. The library then throws and
   catches inside itself and with the runtime, uses RTTI, a string stream and std::cout, and
   thread_local objects with constructors; its static destructor runs at exit. */
#include <dlfcn.h>
#include <stdio.h>

int main(int argc, char **argv)
{
	(void)argc;
	(void)argv;
	printf("program (C): loading the library\n");
	fflush(stdout);
	void *lib = dlopen("libcxxdyn.so", RTLD_NOW);
	if (!lib) { printf("dlopen: %s\n", dlerror()); return 1; }
	void (*selftest)(void) = (void (*)(void))dlsym(lib, "cxxdyn_selftest");
	if (!selftest) { printf("dlsym: %s\n", dlerror()); return 1; }
	selftest();
	void *again = dlopen("libc++.so", RTLD_NOW | RTLD_NOLOAD);
	printf("program (C): libc++.so loaded once: %s\n", again ? "yes" : "no");
	printf("program (C): exiting\n");
	fflush(stdout);
	return 0;
}
