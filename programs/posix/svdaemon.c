/* svdaemon: the test daemon for services started on demand.

   svdaemon                 as a service: takes its listening socket as descriptor 3, as
                            systemd's socket activation hands it (LISTEN_FDS=1, LISTEN_PID its
                            own pid), and answers each connection's line with
                            "svdaemon <pid> <n>: <line>" (n counts connections). "quit" makes it
                            exit 0 after answering, "fail" exit 3.
   svdaemon serve PATH      binds and listens itself (a boot or manual service), then as above.
   svdaemon ask NAME LINE   connects to NAME (a path, or @abstract), sends LINE and prints the
                            answer. Exits 1 if it cannot connect. */
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static socklen_t address(const char *name, struct sockaddr_un *sa) {
    memset(sa, 0, sizeof *sa);
    sa->sun_family = AF_UNIX;
    size_t len = strlen(name);
    if (len >= sizeof sa->sun_path) len = sizeof sa->sun_path - 1;
    if (name[0] == '@') {
        memcpy(sa->sun_path + 1, name + 1, len - 1);
        return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + len);
    }
    memcpy(sa->sun_path, name, len);
    return (socklen_t)(offsetof(struct sockaddr_un, sun_path) + len + 1);
}

static int ask(const char *name, const char *line) {
    struct sockaddr_un sa;
    socklen_t len = address(name, &sa);
    int s = socket(AF_UNIX, SOCK_STREAM, 0);
    if (s < 0 || connect(s, (struct sockaddr *)&sa, len) < 0) {
        fprintf(stderr, "svdaemon: cannot connect to %s: %s\n", name, strerror(errno));
        return 1;
    }
    dprintf(s, "%s\n", line);
    char buf[512];
    ssize_t n;
    while ((n = read(s, buf, sizeof buf)) > 0) fwrite(buf, 1, (size_t)n, stdout);
    close(s);
    return 0;
}

static int serve(int listener) {
    int acceptconn = 0;
    socklen_t optlen = sizeof acceptconn;
    if (getsockopt(listener, SOL_SOCKET, SO_ACCEPTCONN, &acceptconn, &optlen) < 0 || !acceptconn) {
        fprintf(stderr, "svdaemon: descriptor %d is not a listening socket\n", listener);
        return 2;
    }
    printf("svdaemon %d: listening\n", (int)getpid());
    fflush(stdout);
    for (int count = 1;; count++) {
        int c = accept(listener, NULL, NULL);
        if (c < 0) { if (errno == EINTR) continue; perror("svdaemon: accept"); return 2; }
        char line[256];
        ssize_t n = read(c, line, sizeof line - 1);
        line[n < 0 ? 0 : n] = 0;
        line[strcspn(line, "\n")] = 0;
        dprintf(c, "svdaemon %d %d: %s\n", (int)getpid(), count, line);
        close(c);
        if (strcmp(line, "quit") == 0) return 0;
        if (strcmp(line, "fail") == 0) return 3;
    }
}

int main(int argc, char **argv) {
    if (argc == 4 && strcmp(argv[1], "ask") == 0) return ask(argv[2], argv[3]);
    if (argc == 3 && strcmp(argv[1], "serve") == 0) {
        struct sockaddr_un sa;
        socklen_t len = address(argv[2], &sa);
        int s = socket(AF_UNIX, SOCK_STREAM, 0);
        if (s < 0 || bind(s, (struct sockaddr *)&sa, len) < 0 || listen(s, 8) < 0) { perror("svdaemon: listen"); return 2; }
        return serve(s);
    }
    const char *fds = getenv("LISTEN_FDS"), *pid = getenv("LISTEN_PID");
    if (!fds || !pid || atoi(fds) != 1 || atoi(pid) != (int)getpid()) {
        fprintf(stderr, "svdaemon: no socket handed over (LISTEN_FDS=%s LISTEN_PID=%s, pid %d)\n", fds ? fds : "", pid ? pid : "", (int)getpid());
        return 2;
    }
    return serve(3);
}
