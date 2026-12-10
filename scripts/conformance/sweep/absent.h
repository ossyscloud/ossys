/* The system calls musl makes that posix.ts deliberately does not provide: each answers ENOSYS, without a message on the console
   (the calls left absent on purpose: message queues, System V IPC and a few others). */
static const struct { int nr; const char *name; } absent_[] = {
  {180, "mq_open"}, {181, "mq_unlink"}, {184, "mq_notify"}, {185, "mq_getsetattr"}, {186, "msgget"}, {187, "msgctl"}, {188, "msgrcv"}, {189, "msgsnd"}, {190, "semget"}, {191, "semctl"}, {193, "semop"}, {194, "shmget"}, {195, "shmctl"}, {196, "shmat"}, {197, "shmdt"}, {234, "remap_file_pages"}, {244, "arch_specific_syscall"}, {281, "execveat"}, {283, "membarrier"}
};
