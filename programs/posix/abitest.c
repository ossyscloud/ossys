// build: -Ipackages/c/include packages/c/ossys.c
/* Exercises the generated C bindings (packages/c): a lookup, an option, a list of
   records, an error from a method, several calls made together, and a program started by its path
   from a process. Then a descriptor whose handle has been let go, and a socket named as a directory:
   each an error (EBADF, ENOTDIR), not the end of the program. */
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <ossys/abi.h>
#include <ossys/shared.h>

int main(void) {
  ossys_handle env, procs, fs, root, file;
  ossys_string_option_t home;
  ossys_kernel_process_info_list_t list;
  ossys_fs_errno_t problem;
  if (ossys_lookup(OSSYS_SYSTEM_ENV, &env) || ossys_lookup(OSSYS_KERNEL_PROCESS, &procs) || ossys_lookup(OSSYS_FS_FILESWITCH, &fs)) { puts(ossys_error()); return 1; }
  if (ossys_system_env_get(env, "HOME", &home) == 0) printf("HOME=%s\n", home.some ? home.value : "(none)");
  if (ossys_system_env_get(env, "NO_SUCH_VARIABLE", &home) == 0) printf("unset=%d\n", home.some);
  if (ossys_kernel_process_list(procs, &list) == 0)
    for (uint32_t i = 0; i < list.len; i++)
      if (list.items[i].pid == (uint32_t)getpid()) printf("me=%s args=%u group=%u\n", list.items[i].name, list.items[i].args.len, list.items[i].group == (uint32_t)getpgrp());
  if (ossys_fs_fileswitch_root(fs, &root, &problem) == 0)
    printf("open=%d %s\n", ossys_fs_descriptor_open_at(root, "no/such/file", OSSYS_FS_OPEN_FLAGS_READ, 0, &file, &problem), ossys_fs_errno_name(problem));
  printf("lookup=%d\n", ossys_lookup("ossys:no/such@1", &file));
  /* Several calls made together (one call of the kernel's): noted, sent, and each one's answer read in order. */
  ossys_string_option_t first, second;
  ossys_together_begin();
  ossys_system_env_get(env, "HOME", NULL);
  ossys_system_env_get(env, "NO_SUCH_VARIABLE", NULL);
  ossys_fs_descriptor_open_at(root, "no/such/file", OSSYS_FS_OPEN_FLAGS_READ, 0, NULL, NULL);
  int sent = ossys_together_send();
  int one = ossys_system_env_get(env, "", &first), two = ossys_system_env_get(env, "", &second), three = ossys_fs_descriptor_open_at(root, "", 0, 0, &file, &problem);
  ossys_together_end();
  printf("together=%d %d:%s %d:%d %d:%s\n", sent, one, first.some ? first.value : "", two, second.some, three, ossys_fs_errno_name(problem));
  ossys_release();

  /* A child of its own session, found by its name in /bin; then one that is not there. */
  const char *echo[] = { "hello", "from", "abitest", NULL }, *none[] = { "nosuchprogram", NULL };
  ossys_handle child;
  ossys_kernel_exit_status_t status;
  uint32_t pid = 0, session = 0;
  if (ossys_start(echo, "/", true, &child) != 0) { printf("start: %s\n", ossys_error()); return 1; }
  ossys_kernel_child_pid(child, &pid);
  ossys_kernel_process_get_session(procs, pid, &session, NULL);
  ossys_kernel_child_wait(child, &status);
  printf("child ended %d, own session %d\n", status.code, session == pid);
  printf("missing=%d %s\n", ossys_start(none, NULL, false, NULL), ossys_error());

  /* A shared region: three forked children add to a word under a lock of their own in it (word 0),
     and count themselves done (word 1), which the parent waits on; then it is opened again by its token. */
  int r = ossys_shared_create(64);
  char token[33] = "";
  ossys_shared_token(r, token);
  for (int i = 0; i < 3; i++) if (fork() == 0) {
    for (int n = 0; n < 100; n++) {
      while (ossys_shared_cas32(r, 0, 0, 1) != 0) ossys_shared_wait(r, 0, 1, 10);
      int32_t v;
      ossys_shared_read(r, 8, &v, 4);
      v++;
      ossys_shared_write(r, 8, &v, 4);
      ossys_shared_store32(r, 0, 0);
      ossys_shared_wake(r, 0, 1);
    }
    ossys_shared_add32(r, 4, 1);
    ossys_shared_wake(r, 4, -1);
    _exit(0);
  }
  for (int32_t done; (done = ossys_shared_load32(r, 4)) < 3;) ossys_shared_wait(r, 4, done, -1);
  while (wait(NULL) > 0) {}
  int again = ossys_shared_open(token);
  int32_t total = 0;
  ossys_shared_read(again, 8, &total, 4);
  printf("shared=%d size=%d token=%zu past=%d\n", total, ossys_shared_size(again), strlen(token), ossys_shared_read(again, 62, &total, 4));
  ossys_shared_close(again);
  ossys_shared_close(r);
  printf("gone=%d\n", ossys_shared_open(token));

  struct stat st;
  int fd = open("/tmp/abitest.fd", O_CREAT | O_RDWR, 0644);
  ossys_drop(ossys_fd_handle(fd));
  int stated = fstat(fd, &st), why = errno;
  int s = socket(AF_INET, SOCK_DGRAM, 0), at = openat(s, "x", O_RDONLY);
  printf("dropped=%d %s socket-dir=%d %s\n", stated, strerror(why), at, strerror(errno));
  return 0;
}
