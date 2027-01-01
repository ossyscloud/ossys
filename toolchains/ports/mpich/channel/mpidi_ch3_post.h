/* OSSys's channel for MPICH's ch3 device: the progress engine's names. Ours, BSD-3-Clause. */
#ifndef MPIDI_CH3_POST_H_INCLUDED
#define MPIDI_CH3_POST_H_INCLUDED

/* Messages up to this size are sent at once; longer ones when the receiver has asked for them. */
#if !defined(MPIDI_CH3_EAGER_MAX_MSG_SIZE)
#define MPIDI_CH3_EAGER_MAX_MSG_SIZE (128 * 1024)
#endif

#define MPIDI_CH3_Progress_start(state)                                     \
{                                                                           \
    (state)->ch.completion_count = MPIDI_CH3I_progress_completion_count;    \
}
#define MPIDI_CH3_Progress_end(state) do { } while (0)
#define MPIDI_CH3_Progress_poke() (MPIDI_CH3_Progress_test())

int MPIDI_CH3I_Progress(int blocking, MPID_Progress_state * state);
#define MPIDI_CH3_Progress_test() MPIDI_CH3I_Progress(FALSE, NULL)
#define MPIDI_CH3_Progress_wait(state) MPIDI_CH3I_Progress(TRUE, state)

#endif
