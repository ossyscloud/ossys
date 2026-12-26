#ifndef BLINK_WASMJIT_H_
#define BLINK_WASMJIT_H_
// The translator to WebAssembly (wasmjit.c), part of OSSys's Blink port.
#include "blink/types.h"
struct Machine;
void WasmJitExecute(struct Machine *);
int WasmJitChain(struct Machine *);
void WasmJitInvalidate(void);
void WasmJitFill(struct Machine *, u64, u64);
void WasmJitResetTlb(struct Machine *);
void WasmJitForget(struct Machine *, u64);
#endif
