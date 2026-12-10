/* ossys: the Open Sound System's /dev/dsp interface (<sys/soundcard.h> includes this), as the POSIX
   personality answers it (packages/personalities/src/posix.ts, "Sound: /dev/dsp"). The request
   numbers are the Linux ABI's (_IO, _IOR and _IOWR of type 'P'). Playback only: the device takes
   AFMT_U8 and AFMT_S16_LE (SNDCTL_DSP_GETFMTS says so), one or two channels; the other formats are
   named because programs name them, and SNDCTL_DSP_GETISPACE (recording) is refused. */
#ifndef OSSYS_LINUX_SOUNDCARD_H
#define OSSYS_LINUX_SOUNDCARD_H

typedef struct audio_buf_info {
    int fragments;  /* fragments that can be written (or read) without waiting */
    int fragstotal; /* fragments in the device's buffer */
    int fragsize;   /* bytes in a fragment */
    int bytes;      /* bytes that can be written (or read) without waiting */
} audio_buf_info;

#define SNDCTL_DSP_RESET       0x00005000
#define SNDCTL_DSP_SYNC        0x00005001
#define SNDCTL_DSP_SPEED       0xc0045002
#define SNDCTL_DSP_STEREO      0xc0045003
#define SNDCTL_DSP_GETBLKSIZE  0xc0045004
#define SNDCTL_DSP_SETFMT      0xc0045005
#define SNDCTL_DSP_CHANNELS    0xc0045006
#define SNDCTL_DSP_POST        0x00005008
#define SNDCTL_DSP_SUBDIVIDE   0xc0045009
#define SNDCTL_DSP_SETFRAGMENT 0xc004500a
#define SNDCTL_DSP_GETFMTS     0x8004500b
#define SNDCTL_DSP_GETOSPACE   0x8010500c
#define SNDCTL_DSP_GETISPACE   0x8010500d
#define SNDCTL_DSP_NONBLOCK    0x0000500e
#define SNDCTL_DSP_GETCAPS     0x8004500f
#define SNDCTL_DSP_GETODELAY   0x80045017

#define AFMT_QUERY     0x00000000
#define AFMT_MU_LAW    0x00000001
#define AFMT_A_LAW     0x00000002
#define AFMT_IMA_ADPCM 0x00000004
#define AFMT_U8        0x00000008
#define AFMT_S16_LE    0x00000010
#define AFMT_S16_BE    0x00000020
#define AFMT_S8        0x00000040
#define AFMT_U16_LE    0x00000080
#define AFMT_U16_BE    0x00000100
#define AFMT_MPEG      0x00000200

#endif
