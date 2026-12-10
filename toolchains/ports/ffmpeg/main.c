/* ffmpeg, ffprobe and ffplay as one program (toolchains/ports/ffmpeg/build.sh): the tool is chosen by
   the name the program was run as (/usr/bin/ffprobe and /usr/bin/ffplay are links to /usr/bin/ffmpeg).
   Each tool's main was renamed <tool>_main when its files were compiled again for this.
   Copyright (c) 2026, the OSSys authors. BSD-3-Clause. */
#include <string.h>

int ffmpeg_main(int argc, char **argv);
int ffprobe_main(int argc, char **argv);
int ffplay_main(int argc, char **argv);

int main(int argc, char **argv)
{
    const char *name = argc > 0 && argv[0] ? argv[0] : "ffmpeg", *slash = strrchr(name, '/');
    if (slash) name = slash + 1;
    if (!strncmp(name, "ffprobe", 7)) return ffprobe_main(argc, argv);
    if (!strncmp(name, "ffplay", 6)) return ffplay_main(argc, argv);
    return ffmpeg_main(argc, argv);
}
