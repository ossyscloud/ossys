// free: how much memory is in use and how much is left, from /proc/meminfo, laid out as procps's free.
//
// In a browser the total is nominal (a tab is not told the machine's memory: see ProcFS); what is
// used is real: the memory of every process, and "shared" is what the RAM discs hold.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static long long field(const char *text, const char *key) {
    size_t n = strlen(key);
    for (const char *line = text; line && *line; line = strchr(line, '\n') ? strchr(line, '\n') + 1 : NULL)
        if (strncmp(line, key, n) == 0 && line[n] == ':') return atoll(line + n + 1) * 1024;
    return 0;
}

static int human, shift = 10;

static void put(long long bytes) {
    if (!human) { printf(" %11lld", shift < 0 ? bytes : bytes >> shift); return; }
    static const char units[] = "BKMGT";
    double v = (double)bytes;
    int u = 0;
    while (v >= 1024 && u < 4) { v /= 1024; u++; }
    char text[32];
    if (u == 0) snprintf(text, sizeof text, "%lldB", bytes);
    else if (v < 10) snprintf(text, sizeof text, "%.1f%ci", v, units[u]);
    else snprintf(text, sizeof text, "%.0f%ci", v, units[u]);
    printf(" %11s", text);
}

int main(int argc, char **argv) {
    int total = 0;
    for (int i = 1; i < argc; i++) {
        const char *a = argv[i];
        if (!strcmp(a, "-b") || !strcmp(a, "--bytes")) shift = -1;
        else if (!strcmp(a, "-k") || !strcmp(a, "--kibi")) shift = 10;
        else if (!strcmp(a, "-m") || !strcmp(a, "--mebi")) shift = 20;
        else if (!strcmp(a, "-g") || !strcmp(a, "--gibi")) shift = 30;
        else if (!strcmp(a, "-h") || !strcmp(a, "--human")) human = 1;
        else if (!strcmp(a, "-t") || !strcmp(a, "--total")) total = 1;
        else if (!strcmp(a, "--help")) {
            puts("Usage: free [-b|-k|-m|-g|-h] [-t]\n"
                 "Shows memory in use and free. -b bytes, -k kibibytes (the default), -m mebibytes,\n"
                 "-g gibibytes, -h whichever suits each figure, -t a line of totals.");
            return 0;
        } else { fprintf(stderr, "free: unknown option '%s' (try --help)\n", a); return 1; }
    }
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) { perror("free: /proc/meminfo"); return 1; }
    char text[4096];
    size_t n = fread(text, 1, sizeof text - 1, f);
    fclose(f);
    text[n] = 0;
    long long all = field(text, "MemTotal"), unused = field(text, "MemFree"), available = field(text, "MemAvailable");
    long long cache = field(text, "Buffers") + field(text, "Cached"), shared = field(text, "Shmem");
    long long swap = field(text, "SwapTotal"), swapFree = field(text, "SwapFree");
    long long used = all - unused - cache;
    if (used < 0) used = 0;
    printf("%7s %11s %11s %11s %11s %11s %11s\n", "", "total", "used", "free", "shared", "buff/cache", "available");
    printf("%-7s", "Mem:"); put(all); put(used); put(unused); put(shared); put(cache); put(available); putchar('\n');
    printf("%-7s", "Swap:"); put(swap); put(swap - swapFree); put(swapFree); putchar('\n');
    if (total) { printf("%-7s", "Total:"); put(all + swap); put(used + swap - swapFree); put(unused + swapFree); putchar('\n'); }
    return 0;
}
