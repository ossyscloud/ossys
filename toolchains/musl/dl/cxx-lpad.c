/*
 * Linked into a C++ library built with exceptions (`ossys-c++ -dynamic -shared`, from
 * libossys_cxxlpad.a, so only into one whose catch handlers want it): the two things every catch
 * handler the compiler makes uses directly, kept by each library for itself.
 *
 * A handler writes which landing pad it is and where its table of what it catches is into
 * __wasm_lpad_context, then calls _Unwind_CallPersonality, which hands the exception and the
 * address of that context to C++'s personality routine (__gxx_personality_wasm0, the C++
 * runtime's: the program's, or libc++.so's), which reads the table and writes back which catch
 * clause matched. The context is thread-local, and a WebAssembly module cannot import another
 * module's thread-local variable; but the personality routine is handed its address and reads
 * and writes it only through that, so each library may keep its own, with its own copy of the
 * function beside it. Both are hidden: neither is exported, and the library's handlers use its
 * own. The exception tag, and everything else of the runtime, is the one runtime's (imported).
 */
#include <stdint.h>

struct ossys_lpad_context {
	uintptr_t lpad_index; /* (written by the handler) */
	uintptr_t lsda;       /* (written by the handler) */
	uintptr_t selector;   /* (written by the personality routine) */
};

/* (Thread-local as the compiler declares it; without threads the compiler makes it an ordinary variable.) */
__attribute__((visibility("hidden"))) _Thread_local struct ossys_lpad_context __wasm_lpad_context;

/* The personality routine's arguments: version 1, the search phase (1), the exception's class
   (the first member of an _Unwind_Exception), the exception, and the context. */
int __gxx_personality_wasm0(int version, int actions, uint64_t exception_class, void *exception, void *context);

__attribute__((visibility("hidden"))) int _Unwind_CallPersonality(void *exception)
{
	__wasm_lpad_context.selector = 0;
	return __gxx_personality_wasm0(1, 1, *(const uint64_t *)exception, exception, &__wasm_lpad_context);
}
