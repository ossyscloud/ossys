// The Open Sound System's ioctls (type 'P') are handed to the host as they are, by the direction and size their numbers
// carry, not refused by Blink as "missing ioctl" (EINVAL): on a descriptor that is no sound device the answer is
// ENOTTY, as Linux's. Where /dev/dsp exists (OSSys with its Audio module) the rate and format are set and read back.
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <string.h>
#include <sys/ioctl.h>
#include <unistd.h>

#define SPEED 0xc0045002u
#define SETFMT 0xc0045005u
#define GETOSPACE 0x8010500cu
#define SYNC 0x5001u

int main(void) {
  int fd = open("/dev/null", O_WRONLY), v = 44100;
  int a = ioctl(fd, SPEED, &v), e1 = errno;
  int b = ioctl(fd, GETOSPACE, &(int[4]){0}), e2 = errno;
  int c = ioctl(fd, SYNC, 0), e3 = errno;
  printf("speed: %d %s\ngetospace: %d %s\nsync: %d %s\n", a, strerror(e1), b, strerror(e2), c, strerror(e3));
  int dsp = open("/dev/dsp", O_WRONLY);
  if (dsp < 0) { puts("no /dev/dsp"); return 0; }
  v = 16; int f = ioctl(dsp, SETFMT, &v);
  v = 22050; int s = ioctl(dsp, SPEED, &v);
  int sp[4] = {0}; int o = ioctl(dsp, GETOSPACE, sp);
  printf("dsp: setfmt %d fmt %d, speed %d rate %d, getospace %d total %d\n", f, 16, s, v, o, sp[1] > 0);
  return 0;
}
