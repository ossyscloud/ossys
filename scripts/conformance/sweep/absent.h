/* The system calls musl makes that posix.ts deliberately does not provide: each answers ENOSYS, without a message on the console
   (the calls left absent on purpose: System V shared memory and a few others; message queues and semaphores are the Sync
   module's since 23 Dec 2026, sweep/ipc.c). */
static const struct { int nr; const char *name; } absent_[] = {
  {194, "shmget"}, {195, "shmctl"}, {196, "shmat"}, {197, "shmdt"}, {234, "remap_file_pages"}, {244, "arch_specific_syscall"}, {281, "execveat"}, {283, "membarrier"}
};
