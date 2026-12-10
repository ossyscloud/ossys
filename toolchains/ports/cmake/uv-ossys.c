/* libuv's platform functions for OSSys (CMake's bundled copy, Utilities/cmlibuv): what a port's
   platform file (src/unix/linux.c and the like) gives and the generic POSIX files do not. libuv is
   built for OSSys as a generic POSIX system (uv/posix.h, src/unix/posix-poll.c: poll, not epoll,
   which OSSys refuses), with its Linux code left out; see toolchains/ports/cmake/build.sh.
   Written for OSSys (BSD-3-Clause); the interface is libuv's (MIT). */
#include "uv.h"
#include "internal.h"

#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

int uv_resident_set_memory(size_t* rss) {
  /* /proc/self/statm: size and resident, in pages (OSSys's ProcFS makes it up from the kernel). */
  FILE* f = fopen("/proc/self/statm", "r");
  unsigned long size, resident;
  int n;
  if (f == NULL) return UV__ERR(errno);
  n = fscanf(f, "%lu %lu", &size, &resident);
  fclose(f);
  if (n != 2) return UV_EINVAL;
  *rss = (size_t) resident * (size_t) getpagesize();
  return 0;
}

int uv_uptime(double* uptime) {
  struct timespec now;
  if (clock_gettime(CLOCK_BOOTTIME, &now)) return UV__ERR(errno);
  *uptime = now.tv_sec + now.tv_nsec / 1e9;
  return 0;
}

int uv_cpu_info(uv_cpu_info_t** cpu_infos, int* count) {
  long n = sysconf(_SC_NPROCESSORS_ONLN);
  long i;
  if (n < 1) n = 1;
  *cpu_infos = uv__calloc(n, sizeof(**cpu_infos));
  if (*cpu_infos == NULL) return UV_ENOMEM;
  for (i = 0; i < n; i++) {
    (*cpu_infos)[i].model = uv__strdup("WebAssembly (browser)");
    if ((*cpu_infos)[i].model == NULL) {
      uv_free_cpu_info(*cpu_infos, (int) i);
      return UV_ENOMEM;
    }
  }
  *count = (int) n;
  return 0;
}

int uv_interface_addresses(uv_interface_address_t** addresses, int* count) {
  *addresses = NULL;
  *count = 0;
  return UV_ENOSYS;
}

void uv_free_interface_addresses(uv_interface_address_t* addresses, int count) {
  (void) count;
  uv__free(addresses);
}

uint64_t uv_get_constrained_memory(void) {
  return 0; /* No limit is known. */
}

uint64_t uv_get_available_memory(void) {
  return uv_get_free_memory();
}
