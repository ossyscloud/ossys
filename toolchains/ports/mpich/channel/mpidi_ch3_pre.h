/* OSSys's channel for MPICH's ch3 device: what the device's own headers need of it (channel.c says how it works).
   Ours, BSD-3-Clause; the names and shapes are the device's, as in its other channels. */
#ifndef MPIDI_CH3_PRE_H_INCLUDED
#define MPIDI_CH3_PRE_H_INCLUDED

#include <stdint.h>

/* One machine, one job: no MPI_Comm_spawn, connect or accept. */
#define MPIDI_CH3_HAS_NO_DYNAMIC_PROCESS
#define MPIDI_DEV_IMPLEMENTS_KVS

typedef struct {
    int dummy;
} MPIDI_CH3I_CH_comm_t;

/* One other rank: the ring to it and the ring from it, as offsets in the shared region. */
typedef struct MPIDI_CH3I_VC {
    struct MPIR_Request *sendq_head;
    struct MPIR_Request *sendq_tail;
    struct MPIR_Request *recv_active;   /* the message whose data is arriving */
    int peer;                   /* its rank, or -1: no rings (this rank itself) */
    int terminating;            /* closed once its send queue is empty */
    uint32_t out, out_head, out_tail;   /* the ring to it; bytes put in; bytes it was last seen to have taken */
    uint32_t in, in_tail;       /* the ring from it; bytes taken out */
} MPIDI_CH3I_VC;

#define MPIDI_CH3_VC_DECL struct MPIDI_CH3I_VC ch;

typedef struct MPIDI_CH3I_Progress_state {
    int completion_count;
} MPIDI_CH3I_Progress_state;

#define MPIDI_CH3_PROGRESS_STATE_DECL MPIDI_CH3I_Progress_state ch;

extern volatile unsigned int MPIDI_CH3I_progress_completion_count;

#if defined(MPICH_IS_THREADED)
/* (A request another thread waits for has completed: threads asleep in the progress engine look again.) */
#define MPIDI_CH3I_PROGRESS_WAKEUP                                     \
    do {                                                               \
        if (MPIDI_CH3I_progress_blocked) MPIDI_CH3I_Progress_wakeup(); \
    } while (0)
#endif

#endif
