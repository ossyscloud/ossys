/* lwIP's view of the compiler and C library, for tunneld (OSSys): musl on wasm32. BSD-3-Clause, as OSSys. */
#ifndef ARCH_CC_H
#define ARCH_CC_H
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#define LWIP_PLATFORM_DIAG(x) do { printf x; } while (0)
#define LWIP_PLATFORM_ASSERT(x) do { fprintf(stderr, "tunneld: lwIP: %s\n", x); abort(); } while (0)
#define LWIP_NO_UNISTD_H 0
#define LWIP_TIMEVAL_PRIVATE 0
#define LWIP_ERRNO_STDINCLUDE 1
#ifndef BYTE_ORDER
#define BYTE_ORDER LITTLE_ENDIAN
#endif
#endif
