// pop to a memory operand addressed by %rsp: x86 raises %rsp first, then forms the address (V8's frame-dropping
// tail calls use `pop 0x88(%rsp)`). Prints the slot above the one popped and the slot below it: "1234 0".
#include <stdio.h>
int main(void) {
  unsigned long above, below;
  __asm__ volatile(
      "lea -256(%%rsp),%%rsp\n\t"
      "movq $0,0x8(%%rsp)\n\t"
      "movq $0,(%%rsp)\n\t"
      "movq $0x1234,%%rax\n\t"
      "push %%rax\n\t"
      "pop 0x8(%%rsp)\n\t"
      "movq 0x8(%%rsp),%0\n\t"
      "movq (%%rsp),%1\n\t"
      "lea 256(%%rsp),%%rsp\n\t"
      : "=r"(above), "=r"(below)
      :
      : "rax", "memory");
  printf("%lx %lx\n", above, below);
  return 0;
}
