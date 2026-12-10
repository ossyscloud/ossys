/* ossys, threaded libc: the thread pointer is a thread-local variable (each thread's instance has
   its own __tls_base), set by __set_thread_area. */
extern _Thread_local uintptr_t __ossys_thread_pointer;

static inline uintptr_t __get_tp(void) { return __ossys_thread_pointer; }

#define MC_PC __gregs[0]
