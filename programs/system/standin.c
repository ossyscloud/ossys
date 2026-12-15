/* standin: does nothing until a signal ends it. The Checkpoint module takes its image once, and a thaw makes it again,
   stopped, in the place of each process a freeze left out, so that the parent of that process sees it end.
   (It names fork, never called, so that it is built with Asyncify, which a freeze needs.) */
#include <unistd.h>

int main(int argc, char **argv) {
  (void)argv;
  if (argc > 9999) fork();
  for (;;) pause();
}
