/* fstest: exercises the file system calls of the POSIX personality and reports each result.
   Run with a scratch directory as its argument. */
#include <dirent.h>
#include <errno.h>
#include <stddef.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <mntent.h>
#include <sys/stat.h>
#include <sys/statfs.h>
#include <sys/statvfs.h>
#include <unistd.h>

static int failures;
#define CHECK(what, cond) do { if (cond) printf("ok   %s\n", what); else { printf("FAIL %s (errno %d: %s)\n", what, errno, strerror(errno)); failures++; } } while (0)

static int cmp(const void *a, const void *b) { return strcmp(*(const char **)a, *(const char **)b); }

int main(int argc, char **argv) {
    char buf[256], cwd[256];
    struct stat st;
    if (argc < 2) return 2;

    CHECK("chdir", chdir(argv[1]) == 0);
    CHECK("getcwd", getcwd(cwd, sizeof cwd) && strcmp(cwd, argv[1]) == 0);
    CHECK("mkdir", mkdir("d", 0755) == 0);
    CHECK("mkdir again is EEXIST", mkdir("d", 0755) == -1 && errno == EEXIST);

    int fd = open("d/file", O_RDWR | O_CREAT | O_TRUNC, 0644);
    CHECK("open create", fd >= 0);
    CHECK("write", write(fd, "hello world", 11) == 11);
    CHECK("fsync and fdatasync say yes, sync returns", fsync(fd) == 0 && fdatasync(fd) == 0 && (sync(), 1));
    CHECK("fdatasync on a bad descriptor is EBADF", fdatasync(99) == -1 && errno == EBADF);
    CHECK("lseek", lseek(fd, 6, SEEK_SET) == 6);
    CHECK("read", read(fd, buf, sizeof buf) == 5 && memcmp(buf, "world", 5) == 0);
    CHECK("pread leaves the position", pread(fd, buf, 5, 0) == 5 && memcmp(buf, "hello", 5) == 0 && lseek(fd, 0, SEEK_CUR) == 11);
    CHECK("fstat", fstat(fd, &st) == 0 && st.st_size == 11 && S_ISREG(st.st_mode));
    CHECK("ftruncate", ftruncate(fd, 5) == 0 && fstat(fd, &st) == 0 && st.st_size == 5);
    int dup1 = dup(fd);
    CHECK("dup shares the position", dup1 > fd && lseek(fd, 2, SEEK_SET) == 2 && lseek(dup1, 0, SEEK_CUR) == 2);
    CHECK("flock", flock(fd, LOCK_SH) == 0 && flock(fd, LOCK_UN) == 0);
    CHECK("close", close(fd) == 0 && close(dup1) == 0);
    CHECK("flock on a closed fd is EBADF", flock(fd, LOCK_SH) == -1 && errno == EBADF);
    CHECK("closed fd is EBADF", write(fd, "x", 1) == -1 && errno == EBADF);

    CHECK("stat", stat("d/file", &st) == 0 && st.st_size == 5);
    CHECK("stat dir", stat("d", &st) == 0 && S_ISDIR(st.st_mode));
    CHECK("stat missing is ENOENT", stat("nope", &st) == -1 && errno == ENOENT);
    CHECK("access", access("d/file", R_OK) == 0 && access("nope", F_OK) == -1);
    CHECK("rename", rename("d/file", "d/renamed") == 0 && stat("d/renamed", &st) == 0);
    CHECK("link: a second name, two links", link("d/renamed", "d/linked") == 0 && stat("d/renamed", &st) == 0 && st.st_nlink == 2 && unlink("d/linked") == 0);
    CHECK("symlink, readlink and lstat", symlink("renamed", "d/sym") == 0 && readlink("d/sym", buf, sizeof buf) == 7 && lstat("d/sym", &st) == 0 && S_ISLNK(st.st_mode) && stat("d/sym", &st) == 0 && st.st_size == 5 && unlink("d/sym") == 0);

    FILE *f = fopen("d/second", "w");
    CHECK("fopen/fprintf", f && fprintf(f, "%d %s %.2f\n", 42, "text", 3.14159) > 0 && fclose(f) == 0);
    f = fopen("d/second", "r");
    CHECK("fgets", f && fgets(buf, sizeof buf, f) && strcmp(buf, "42 text 3.14\n") == 0);
    if (f) fclose(f);

    DIR *dir = opendir("d");
    CHECK("opendir", dir != NULL);
    char *names[16];
    int n = 0;
    struct dirent *e;
    while (dir && (e = readdir(dir)) && n < 16) names[n++] = strdup(e->d_name);
    if (dir) closedir(dir);
    qsort(names, (size_t)n, sizeof *names, cmp);
    buf[0] = 0;
    for (int i = 0; i < n; i++) { strcat(buf, names[i]); strcat(buf, " "); }
    CHECK("readdir", strcmp(buf, ". .. renamed second ") == 0);

    char *big = malloc(3 * 1024 * 1024);
    CHECK("malloc 3 MiB", big != NULL);
    if (big) { memset(big, 7, 3 * 1024 * 1024); CHECK("large memory is usable", big[3 * 1024 * 1024 - 1] == 7); free(big); }

    CHECK("rmdir non-empty is ENOTEMPTY", rmdir("d") == -1 && errno == ENOTEMPTY);
    CHECK("unlink", unlink("d/renamed") == 0 && unlink("d/second") == 0);
    CHECK("rmdir", rmdir("d") == 0);
    CHECK("chdir ..", chdir("..") == 0 && getcwd(cwd, sizeof cwd) != NULL);
    /* No st_dev tells volumes apart, so the inode numbers must: git takes two paths with one inode for one directory. */
    struct stat sr, sh, st_tmp;
    CHECK("volumes' roots have different inodes", stat("/", &sr) == 0 && stat("/home", &sh) == 0 && stat("/tmp", &st_tmp) == 0 &&
          sr.st_ino != sh.st_ino && sr.st_ino != st_tmp.st_ino && sh.st_ino != st_tmp.st_ino);
    /* Each filing system has a device number of its own (the desktop mounts three; the tests' tree is one). */
    CHECK("devices are not 0", sr.st_dev != 0 && sh.st_dev != 0 && st_tmp.st_dev != 0);
    CHECK("a mount point and what is inside it share a device", stat("/home/.", &st) == 0 && st.st_dev == sh.st_dev && stat("/tmp/..", &st) == 0 && st.st_dev == sr.st_dev);

    /* statfs and statvfs, by name and by descriptor. */
    struct statfs sf, sf2;
    struct statvfs sv;
    CHECK("struct statfs is 88 bytes with the counts at 8", sizeof sf == 88 && offsetof(struct statfs, f_blocks) == 8 && offsetof(struct statfs, f_namelen) == 56);
    CHECK("statfs", statfs(argv[1], &sf) == 0 && sf.f_bsize > 0 && sf.f_blocks > 0 && sf.f_bfree <= sf.f_blocks && sf.f_bavail <= sf.f_bfree && sf.f_namelen == 255 && sf.f_type == 0x01021994);
    int dfd = open(argv[1], O_RDONLY);
    CHECK("fstatfs agrees with statfs", dfd >= 0 && fstatfs(dfd, &sf2) == 0 && sf2.f_blocks == sf.f_blocks && sf2.f_type == sf.f_type && sf2.f_fsid.__val[0] == sf.f_fsid.__val[0]);
    CHECK("statvfs", statvfs(argv[1], &sv) == 0 && sv.f_bsize == sf.f_bsize && sv.f_blocks == sf.f_blocks && sv.f_bavail == sf.f_bavail && sv.f_namemax == 255 && !(sv.f_flag & ST_RDONLY));
    CHECK("fstatvfs", dfd >= 0 && fstatvfs(dfd, &sv) == 0 && sv.f_blocks == sf.f_blocks);
    if (dfd >= 0) close(dfd);
    CHECK("statfs of a missing path is ENOENT", statfs("/nope/nothing", &sf) == -1 && errno == ENOENT);
    CHECK("fstatfs on a bad descriptor is EBADF", fstatfs(999, &sf) == -1 && errno == EBADF);
    CHECK("a read-only filing system has no room", statvfs("/bin", &sv) == 0 && (!(sv.f_flag & ST_RDONLY) || sv.f_bfree == 0));
    /* Writing takes room from the volume, and deleting gives it back. */
    {
        char path[300];
        snprintf(path, sizeof path, "%s/space", argv[1]);
        struct statvfs before, during, after;
        int ok = statvfs(argv[1], &before) == 0;
        int wfd = open(path, O_RDWR | O_CREAT | O_TRUNC, 0644);
        static char chunk[1 << 16];
        ok = ok && wfd >= 0;
        for (int i = 0; ok && i < 16; i++) ok = write(wfd, chunk, sizeof chunk) == (ssize_t)sizeof chunk;
        ok = ok && statvfs(argv[1], &during) == 0 && before.f_bfree - during.f_bfree == (1u << 20) / before.f_frsize;
        if (wfd >= 0) close(wfd);
        ok = ok && unlink(path) == 0 && statvfs(argv[1], &after) == 0 && after.f_bfree == before.f_bfree;
        CHECK("a megabyte written takes a megabyte of the volume, and unlink returns it", ok);
    }

    /* The table of mounted filing systems: /etc/mtab, made up when opened. */
    {
        FILE *mt = setmntent("/etc/mtab", "r");
        CHECK("setmntent /etc/mtab", mt != NULL);
        int count = 0, root = 0, bad = 0;
        struct mntent *me;
        while (mt && (me = getmntent(mt))) {
            count++;
            if (!*me->mnt_fsname || !*me->mnt_dir || !*me->mnt_type || !*me->mnt_opts || me->mnt_dir[0] != '/') bad++;
            if (strcmp(me->mnt_dir, "/") == 0) root = 1;
        }
        if (mt) endmntent(mt);
        CHECK("mtab lists the mounts, each with all its fields, and the root", count >= 1 && root && !bad);
        struct stat ms;
        CHECK("mtab is a read-only regular file", stat("/etc/mtab", &ms) == 0 && S_ISREG(ms.st_mode) && ms.st_size > 0 && !(ms.st_mode & 0222));
        CHECK("mtab cannot be written", open("/etc/mtab", O_WRONLY) == -1 && errno == EROFS);
    }
    CHECK("getenv", getenv("HOME") != NULL && strcmp(getenv("HOME"), "/home") == 0);
    CHECK("isatty", isatty(1) == 1 && isatty(0) == 1);

    printf("%s\n", failures ? "fstest: FAILED" : "fstest: all passed");
    return failures ? 1 : 0;
}
