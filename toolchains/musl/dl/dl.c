/*
 * dlopen and its family for programs built with `ossys-cc -dynamic`.
 *
 * musl's own dynamic loader is not used: the personality loads a library (a WebAssembly module
 * built with `ossys-cc -dynamic -shared`) into the program's memory and function table, and these functions
 * only ask it to. They take the place of the static libc's stubs (dlopen, __dlsym, dladdr and
 * __dl_invalid_handle are weak there); dlsym, dlclose and dlerror are musl's, on top of them, so an
 * error is kept per thread as musl keeps it. A handle is the personality's number for a library.
 * Linked into a program with --whole-archive, as libc is, so that a library finds all of both.
 */
#define _GNU_SOURCE
#include <dlfcn.h>
#include <stddef.h>

#define OSSYS(name) __attribute__((import_module("ossys"), import_name(name)))
OSSYS("dl_open") int __ossys_dl_open(const char *file, int mode);
OSSYS("dl_sym") int __ossys_dl_sym(int handle, const char *name);
OSSYS("dl_check") int __ossys_dl_check(int handle);
OSSYS("dl_addr") int __ossys_dl_addr(const void *addr, char *file, int filelen, char *name, int namelen, void **base, void **at);
OSSYS("dl_error") int __ossys_dl_error(char *buf, int len);

__attribute__((visibility("hidden"))) void __dl_seterr(const char *, ...);

/* What the personality said went wrong, as dlerror is to report it. */
static void seterr(void)
{
	char buf[512];
	int n = __ossys_dl_error(buf, sizeof buf);
	__dl_seterr("%.*s", n, buf);
}

void *dlopen(const char *file, int mode)
{
	int h = __ossys_dl_open(file, mode);
	if (!h) seterr();
	return (void *)h;
}

void *__dlsym(void *restrict p, const char *restrict s, void *restrict ra)
{
	(void)ra;
	int v = __ossys_dl_sym((int)p, s);
	if (!v) seterr();
	return (void *)v;
}

int __dl_invalid_handle(void *p)
{
	if (__ossys_dl_check((int)p)) return 0;
	__dl_seterr("Invalid library handle %p", p);
	return 1;
}

/* (Not thread-safe in what it hands back, as on systems that keep the names in the loader's own tables.) */
static char dl_file[256], dl_name[256];

int dladdr(const void *addr, Dl_info *info)
{
	void *base = 0, *at = 0;
	int r = __ossys_dl_addr(addr, dl_file, sizeof dl_file, dl_name, sizeof dl_name, &base, &at);
	if (!r) return 0;
	info->dli_fname = dl_file;
	info->dli_fbase = base;
	info->dli_sname = r > 1 ? dl_name : 0;
	info->dli_saddr = r > 1 ? at : 0;
	return 1;
}

/* Linked whole, the C library asks for this (riscv32's cache flush, which a WebAssembly program never makes). */
void *__vdsosym(const char *vername, const char *name)
{
	(void)vername; (void)name;
	return 0;
}
