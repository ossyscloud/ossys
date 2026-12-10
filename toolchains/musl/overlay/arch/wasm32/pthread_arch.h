/* ossys: the thread pointer is an ordinary variable, set by __set_thread_area. */
extern uintptr_t __ossys_thread_pointer;

static inline uintptr_t __get_tp(void) { return __ossys_thread_pointer; }

#define MC_PC __gregs[0]
