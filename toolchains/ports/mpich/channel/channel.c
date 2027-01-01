/* OSSys's channel for MPICH's ch3 device: messages between the ranks of one machine through memory they share.
 * Ours, BSD-3-Clause. The functions are those every ch3 channel has (src/mpid/ch3/include/mpidimpl.h says what each
 * promises); the protocols above them (eager and rendezvous sends, matching, collectives, one-sided operations) are
 * MPICH's own and are not changed.
 *
 * OSSys's processes cannot map the same memory: each is a WebAssembly instance with a memory of its own. What they can
 * share is a region (ossys/shared.h), real shared memory reached by a handle and an offset, one call into the process's
 * own worker for each access and none to the kernel. Rank 0 makes one region under a name nobody can guess and tells it
 * by PMI, and the others open it (by name, which a confined program's processes may use too, as they may not a token).
 * In it, after a word that says how many ranks it is for:
 *
 *   for each rank   a bell: a word added to whenever something has happened that the rank may be waiting for (a message
 *                   put in a ring to it, or room made in a full ring from it), and how many of its threads sleep on it;
 *   for each pair   a ring from one rank to the other: how many bytes were put in and taken out since the start, and
 *                   the bytes. What goes through is a stream: a packet header of fixed size, then the packet's data.
 *
 * So a message is copied twice, as in every MPI's ordinary path over shared memory: into the ring and out of it, the
 * second time straight to where the receiver wants it when it is large. One process writes each word of a ring but
 * `want`, and the words are read and written atomically, which also orders the bytes between them.
 *
 * Waiting: a rank with nothing to do watches its bell for SPIN microseconds and then sleeps on it (a futex wait on the
 * shared word), using no processor until somebody rings. Ringing wakes only when the count says someone sleeps. The
 * sleeper counts itself before its last look at the bell, and the ringer adds to the bell before it reads the count, so
 * one of them always sees the other. MPICH_OSSYS_SPIN=<microseconds> sets how long it watches (default below; 0 when
 * there are more ranks than processors).
 */
#include "mpidi_ch3_impl.h"
#include "mpidrma.h"
#include <ossys/shared.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SPIN_US 50              /* how long to watch the bell before sleeping: about what a sleep and a wake cost */
#define SLEEP_MS 1000           /* the longest sleep: a look round now and then, though nothing should need it */
#define LINE 64
#define RING_MOST (256 * 1024)  /* bytes in a ring, unless there are too many */
#define RINGS_MOST (32 * 1024 * 1024)   /* bytes in all the rings */
#define RING_LEAST 4096
#define GATHER 2048             /* a send this small goes in with one copy call, put together first */
#define PEEK 2048               /* as much is looked at in one go for packet headers and short messages */
#define PACKET sizeof(MPIDI_CH3_Pkt_t)

/* A rank's words, and a ring's. */
#define BELL(rank) (LINE + LINE * (uint32_t) (rank))
#define SLEEPERS(rank) (BELL(rank) + 4)
#define HEAD 0
#define TAIL LINE
#define WANT (LINE + 4)
#define BYTES (2 * LINE)

char MPIDI_CH3_ABIVersion[] = "1.1";
volatile unsigned int MPIDI_CH3I_progress_completion_count = 0;
#ifdef MPICH_IS_THREADED
volatile int MPIDI_CH3I_progress_blocked = 0;   /* how many of this rank's threads are in sleep_or_spin */
volatile int MPIDI_CH3I_progress_wakeup_signalled = FALSE;
#endif

static MPIDI_CH3_PktHandler_Fcn *handlers[MPIDI_CH3_PKT_END_CH3 + 1];
static int region = -1, me, ranks;
static uint32_t ring_size;      /* a power of two */
static int spin_us = SPIN_US;
static MPIDI_PG_t *world;

/* ---- The rings ---- */

static uint32_t ring_at(int from, int to)
{
    uint32_t first = BELL(ranks), index = from * (ranks - 1) + (to > from ? to - 1 : to);
    return first + index * (BYTES + ring_size);
}

static uint32_t region_size(void)
{
    return BELL(ranks) + (uint32_t) ranks * (ranks - 1) * (BYTES + ring_size);
}

static inline void ring_bell(int rank)
{
    ossys_shared_add32(region, BELL(rank), 1);
    if (ossys_shared_load32(region, SLEEPERS(rank)) != 0)
        ossys_shared_wake(region, BELL(rank), -1);
}

static void copy_in(uint32_t ring, uint32_t at, const char *from, uint32_t n)
{
    uint32_t offset = at & (ring_size - 1), first = MPL_MIN(n, ring_size - offset);
    ossys_shared_write(region, ring + BYTES + offset, from, first);
    if (n > first)
        ossys_shared_write(region, ring + BYTES, from + first, n - first);
}

static void copy_out(uint32_t ring, uint32_t at, char *to, uint32_t n)
{
    uint32_t offset = at & (ring_size - 1), first = MPL_MIN(n, ring_size - offset);
    ossys_shared_read(region, ring + BYTES + offset, to, first);
    if (n > first)
        ossys_shared_read(region, ring + BYTES, to + first, n - first);
}

/* Room in the ring to vc, at least `wanted` if it has that much; looks at what the receiver has taken only when needed. */
static uint32_t room(MPIDI_CH3I_VC * ch, uint32_t wanted)
{
    uint32_t space = ring_size - (ch->out_head - ch->out_tail);
    if (space < wanted) {
        ch->out_tail = ossys_shared_load32(region, ch->out + TAIL);
        space = ring_size - (ch->out_head - ch->out_tail);
    }
    return space;
}

/* Puts as much of iov into the ring to vc as there is room for, and moves iov on past it: true if that was all.
   If not, the receiver has been asked to ring when it has made room. A long message goes in by quarters of the ring,
   so that the receiver copies one part out while the next goes in. */
static int put(MPIDI_CH3I_VC * ch, struct iovec **iovp, int *countp)
{
    struct iovec *iov = *iovp;
    int count = *countp, asked = 0;
    size_t total = 0;
    for (int i = 0; i < count; i++)
        total += iov[i].iov_len;
    while (total > 0) {
        uint32_t space = room(ch, MPL_MIN(total, ring_size));
        if (space == 0) {
            if (asked)
                break;
            ossys_shared_store32(region, ch->out + WANT, 1);
            asked = 1;
            continue;
        }
        uint32_t n = MPL_MIN(total, MPL_MIN(space, ring_size / 4)), left = n;
        if (n <= GATHER && count > 1) {
            char small[GATHER];
            uint32_t at = 0;
            while (at < n) {
                uint32_t k = MPL_MIN(iov->iov_len, n - at);
                memcpy(small + at, iov->iov_base, k);
                at += k;
                iov->iov_base = (char *) iov->iov_base + k;
                if ((iov->iov_len -= k) == 0)
                    iov++, count--;
            }
            copy_in(ch->out, ch->out_head, small, n);
        } else {
            uint32_t at = ch->out_head;
            while (left > 0) {
                uint32_t k = MPL_MIN(iov->iov_len, left);
                copy_in(ch->out, at, iov->iov_base, k);
                at += k, left -= k;
                iov->iov_base = (char *) iov->iov_base + k;
                if ((iov->iov_len -= k) == 0)
                    iov++, count--;
            }
        }
        ch->out_head += n;
        total -= n;
        ossys_shared_store32(region, ch->out + HEAD, ch->out_head);
        ring_bell(ch->peer);
        asked = 0;
    }
    /* (Pieces of no length at the end.) */
    while (total == 0 && count > 0)
        iov++, count--;
    *iovp = iov;
    *countp = count;
    return total == 0;
}

/* Says that n more bytes of the ring from vc have been taken, and rings its sender if it waits for room and there is
   now a good deal (it is always asked again before the ring is empty). */
static inline void taken(MPIDI_CH3I_VC * ch, uint32_t n, uint32_t left)
{
    ch->in_tail += n;
    ossys_shared_store32(region, ch->in + TAIL, ch->in_tail);
    if (left <= ring_size / 2 && ossys_shared_load32(region, ch->in + WANT) != 0) {
        ossys_shared_store32(region, ch->in + WANT, 0);
        ring_bell(ch->peer);
    }
}

/* ---- Sending ---- */

/* (A queued request is held by the queue, so that it can be taken off after it has completed.) */
static void enqueue(MPIDI_CH3I_VC * ch, MPIR_Request * req)
{
    MPIR_Request_add_ref(req);
    req->next = NULL;
    if (ch->sendq_tail)
        ch->sendq_tail->next = req;
    else
        ch->sendq_head = req;
    ch->sendq_tail = req;
}

/* A request whose data has all gone or come: what is to be done next, and whether it is finished. */
static int data_done(MPIDI_VC_t * vc, MPIR_Request * req, int *complete)
{
    int (*more) (MPIDI_VC_t *, MPIR_Request *, int *) = req->dev.OnDataAvail;
    *complete = TRUE;
    return more ? more(vc, req, complete) : MPID_Request_complete(req);
}

/* Sends what is queued for vc, as far as there is room. */
static int push(MPIDI_VC_t * vc, int *moved)
{
    MPIDI_CH3I_VC *ch = &vc->ch;
    int mpi_errno = MPI_SUCCESS;
    while (ch->sendq_head) {
        MPIR_Request *req = ch->sendq_head;
        struct iovec *iov = req->dev.iov + req->dev.iov_offset;
        int count = req->dev.iov_count, complete;
        uint32_t before = ch->out_head;
        int all = put(ch, &iov, &count);
        if (ch->out_head != before)
            *moved = TRUE;
        if (!all) {
            req->dev.iov_offset = iov - req->dev.iov;
            req->dev.iov_count = count;
            return MPI_SUCCESS;
        }
        req->dev.iov_offset = 0;
        mpi_errno = data_done(vc, req, &complete);
        MPIR_ERR_CHECK(mpi_errno);
        if (complete) {
            ch->sendq_head = req->next;
            if (!ch->sendq_head)
                ch->sendq_tail = NULL;
            MPIR_Request_free(req);
        }
    }
    if (ch->terminating) {
        ch->terminating = FALSE;
        mpi_errno = MPIDI_CH3U_Handle_connection(vc, MPIDI_VC_EVENT_TERMINATED);
        MPIR_ERR_CHECK(mpi_errno);
    }
  fn_fail:
    return mpi_errno;
}

/* iSend and iSendv: the caller's request stands for the message, and what follows (OnDataAvail) may add to it. */
int MPIDI_CH3_iSendv(MPIDI_VC_t * vc, MPIR_Request * sreq, struct iovec *iov, int n_iov)
{
    int moved;
    MPIR_Assert(n_iov <= MPL_IOV_LIMIT);
    /* (The header is the caller's, and may be gone before it is sent. The iov may be the request's own.) */
    sreq->dev.pending_pkt = *(MPIDI_CH3_Pkt_t *) iov[0].iov_base;
    for (int i = 1; i < n_iov; i++)
        sreq->dev.iov[i] = iov[i];
    sreq->dev.iov[0].iov_base = (void *) &sreq->dev.pending_pkt;
    sreq->dev.iov[0].iov_len = PACKET;
    sreq->dev.iov_offset = 0;
    sreq->dev.iov_count = n_iov;
    enqueue(&vc->ch, sreq);
    return vc->ch.sendq_head == sreq ? push(vc, &moved) : MPI_SUCCESS;
}

int MPIDI_CH3_iSend(MPIDI_VC_t * vc, MPIR_Request * sreq, void *hdr, intptr_t hdr_sz)
{
    struct iovec iov = {.iov_base = hdr,.iov_len = hdr_sz };
    return MPIDI_CH3_iSendv(vc, sreq, &iov, 1);
}

/* iStartMsg and iStartMsgv: a message that is all there; a request is made only if it does not all go at once. */
int MPIDI_CH3_iStartMsgv(MPIDI_VC_t * vc, struct iovec *iov, int n_iov, MPIR_Request ** sreq_ptr)
{
    MPIDI_CH3I_VC *ch = &vc->ch;
    MPIR_Request *sreq;
    int mpi_errno = MPI_SUCCESS;
    *sreq_ptr = NULL;
    MPIR_Assert(n_iov <= MPL_IOV_LIMIT);
    char *header = iov[0].iov_base;
    iov[0].iov_len = PACKET;
    if (ch->sendq_head == NULL && put(ch, &iov, &n_iov))
        return MPI_SUCCESS;
    sreq = MPIR_Request_create(MPIR_REQUEST_KIND__SEND);
    MPIR_ERR_CHKANDJUMP(sreq == NULL, mpi_errno, MPI_ERR_OTHER, "**nomem");
    /* (Held by the caller, who is given it; the queue adds its own hold; completing it lets go of the third.) */
    MPIR_Object_set_ref(sreq, 2);
    for (int i = 0; i < n_iov; i++)
        sreq->dev.iov[i] = iov[i];
    /* (What is left of the header, if any of it is: it is the caller's too.) */
    char *at = iov[0].iov_base;
    if (at >= header && at < header + PACKET) {
        sreq->dev.pending_pkt = *(MPIDI_CH3_Pkt_t *) header;
        sreq->dev.iov[0].iov_base = (char *) &sreq->dev.pending_pkt + (at - header);
    }
    sreq->dev.iov_offset = 0;
    sreq->dev.iov_count = n_iov;
    sreq->dev.OnDataAvail = NULL;
    enqueue(ch, sreq);
    *sreq_ptr = sreq;
  fn_fail:
    return mpi_errno;
}

int MPIDI_CH3_iStartMsg(MPIDI_VC_t * vc, void *hdr, intptr_t hdr_sz, MPIR_Request ** sreq_ptr)
{
    struct iovec iov = {.iov_base = hdr,.iov_len = hdr_sz };
    return MPIDI_CH3_iStartMsgv(vc, &iov, 1, sreq_ptr);
}

/* ---- Receiving ---- */

/* Takes what has come from vc: whole packets as they are, the data of a long message straight to its place. */
static int pull(MPIDI_VC_t * vc, int *moved)
{
    MPIDI_CH3I_VC *ch = &vc->ch;
    int mpi_errno = MPI_SUCCESS;
    for (;;) {
        uint32_t here = (uint32_t) ossys_shared_load32(region, ch->in + HEAD) - ch->in_tail;
        if (here == 0)
            break;
        if (ch->recv_active) {
            MPIR_Request *req = ch->recv_active;
            struct iovec *iov = req->dev.iov + req->dev.iov_offset;
            uint32_t n = MPL_MIN(here, ring_size / 4), got = 0;
            *moved = TRUE;
            while (req->dev.iov_count > 0) {
                uint32_t k = MPL_MIN(iov->iov_len, n - got);
                if (k > 0)
                    copy_out(ch->in, ch->in_tail + got, iov->iov_base, k);
                got += k;
                iov->iov_base = (char *) iov->iov_base + k;
                if ((iov->iov_len -= k) > 0)
                    break;
                iov++, req->dev.iov_offset++, req->dev.iov_count--;
            }
            taken(ch, got, here - got);
            if (req->dev.iov_count == 0) {
                int complete;
                req->dev.iov_offset = 0;
                mpi_errno = data_done(vc, req, &complete);
                MPIR_ERR_CHECK(mpi_errno);
                if (complete)
                    ch->recv_active = NULL;
            }
            continue;
        }
        if (here < PACKET)
            break;
        char seen[PEEK] ATTRIBUTE((aligned(16)));
        uint32_t n = MPL_MIN(here, PEEK), at = 0;
        *moved = TRUE;
        copy_out(ch->in, ch->in_tail, seen, n);
        while (n - at >= PACKET && !ch->recv_active) {
            MPIDI_CH3_Pkt_t pkt;
            intptr_t data = n - at - PACKET;
            MPIR_Request *req = NULL;
            memcpy(&pkt, seen + at, PACKET);
            MPIR_Assert(pkt.type < MPIDI_CH3_PKT_END_CH3);
            at += PACKET;
            mpi_errno = handlers[pkt.type] (vc, &pkt, seen + at, &data, &req);
            MPIR_ERR_CHECK(mpi_errno);
            at += data;
            ch->recv_active = req;
        }
        taken(ch, at, here - at);
    }
  fn_fail:
    return mpi_errno;
}

/* ---- Progress ---- */

static int poke(int *moved)
{
    int mpi_errno = MPI_SUCCESS;
    for (int i = 0; i < ranks; i++) {
        if (i == me)
            continue;
        MPIDI_VC_t *vc = &world->vct[i];
        if (vc->ch.sendq_head || vc->ch.terminating) {
            mpi_errno = push(vc, moved);
            MPIR_ERR_CHECK(mpi_errno);
        }
        mpi_errno = pull(vc, moved);
        MPIR_ERR_CHECK(mpi_errno);
    }
  fn_fail:
    return mpi_errno;
}

/* Waits until this rank's bell no longer reads `bell`: watching it a while, then asleep on it. */
static void wait_for_bell(int bell)
{
    if (spin_us > 0) {
        double until = 0;
        for (;;) {
            for (int i = 0; i < 64; i++)
                if (ossys_shared_load32(region, BELL(me)) != bell)
                    return;
            double now = PMPI_Wtime();
            if (until == 0)
                until = now + spin_us * 1e-6;
            else if (now >= until)
                break;
        }
    }
    ossys_shared_add32(region, SLEEPERS(me), 1);
    ossys_shared_wait(region, BELL(me), bell, SLEEP_MS);
    ossys_shared_add32(region, SLEEPERS(me), -1);
}

int MPIDI_CH3I_Progress(int blocking, MPID_Progress_state * state)
{
    int mpi_errno = MPI_SUCCESS;
    for (;;) {
        int hooks = FALSE, moved = FALSE;
        /* (Read before looking: whatever comes after it changes it.) */
        int bell = region >= 0 ? ossys_shared_load32(region, BELL(me)) : 0;
        mpi_errno = MPIR_Progress_hook_exec_all(-1, &hooks);
        MPIR_ERR_CHECK(mpi_errno);
        if (region >= 0) {
            mpi_errno = poke(&moved);
            MPIR_ERR_CHECK(mpi_errno);
        }
        if (!blocking)
            return MPI_SUCCESS;
        if (hooks)
            MPIDI_CH3_Progress_signal_completion();
        if (state->ch.completion_count != MPIDI_CH3I_progress_completion_count)
            break;
        if (moved)
            continue;
#ifdef MPICH_IS_THREADED
        if (MPIR_IS_THREADED) {
            /* (Another thread may complete what this one waits for, which rings the bell: see PROGRESS_WAKEUP.) */
            MPIDI_CH3I_progress_blocked++;
            MPID_THREAD_CS_EXIT(GLOBAL, MPIR_THREAD_GLOBAL_ALLFUNC_MUTEX);
            if (region >= 0)
                wait_for_bell(bell);
            else
                usleep(100);
            MPID_THREAD_CS_ENTER(GLOBAL, MPIR_THREAD_GLOBAL_ALLFUNC_MUTEX);
            MPIDI_CH3I_progress_blocked--;
            if (state->ch.completion_count != MPIDI_CH3I_progress_completion_count)
                break;
            continue;
        }
#endif
        if (region >= 0)
            wait_for_bell(bell);
    }
  fn_exit:
    if (state)
        state->ch.completion_count = MPIDI_CH3I_progress_completion_count;
    return mpi_errno;
  fn_fail:
    goto fn_exit;
}

#ifdef MPICH_IS_THREADED
void MPIDI_CH3I_Progress_wakeup(void)
{
    if (region >= 0)
        ring_bell(me);
}
#endif

/* ---- Starting and ending ---- */

static int failed(const char *what)
{
    fprintf(stderr, "MPI: rank %d: %s: %s\n", me, what, strerror(errno));
    return MPI_ERR_OTHER;
}

int MPIDI_CH3_Init(int has_parent, MPIDI_PG_t * pg, int rank)
{
    int mpi_errno = MPI_SUCCESS;
    char told[64], name[39];
    me = rank;
    ranks = pg->size;
    world = pg;
    mpi_errno = MPIDI_CH3_PktHandler_Init(handlers, MPIDI_CH3_PKT_END_CH3 + 1);
    MPIR_ERR_CHECK(mpi_errno);
    if (ranks == 1)
        goto fn_exit;

    const char *spin = getenv("MPICH_OSSYS_SPIN");
    if (spin && *spin)
        spin_us = atoi(spin);
    else if (ranks > sysconf(_SC_NPROCESSORS_ONLN))
        spin_us = 0;

    if (me == 0) {
        uint32_t rings = ranks * (ranks - 1);
        ring_size = RING_MOST;
        while (ring_size > RING_LEAST && (uint64_t) rings * ring_size > RINGS_MOST)
            ring_size /= 2;
        unsigned char chance[16];
        getentropy(chance, sizeof chance);
        strcpy(name, "mpich-");
        for (int i = 0; i < 16; i++)
            snprintf(name + 6 + 2 * i, 3, "%02x", chance[i]);
        /* (Less where the system has less to share.) */
        while ((region = ossys_shared_keyed(name, region_size())) < 0 && errno == ENOMEM && ring_size > RING_LEAST)
            ring_size /= 2;
        if (region < 0)
            mpi_errno = failed("no shared memory for this many ranks");
        else
            ossys_shared_store32(region, 0, ranks);
        snprintf(told, sizeof told, "%u:%s", (unsigned) ring_size, name);
        int put_errno = MPIR_pmi_kvs_put("ossys-region", told);
        MPIR_ERR_CHECK(mpi_errno);
        mpi_errno = put_errno;
        MPIR_ERR_CHECK(mpi_errno);
    }
    mpi_errno = MPIR_pmi_barrier();
    MPIR_ERR_CHECK(mpi_errno);
    if (me != 0) {
        mpi_errno = MPIR_pmi_kvs_get(0, "ossys-region", told, sizeof told);
        MPIR_ERR_CHECK(mpi_errno);
        char *said = strchr(told, ':');
        ring_size = strtoul(told, NULL, 10);
        region = said ? ossys_shared_keyed(said + 1, region_size()) : (errno = ENOENT, -1);
        if (region < 0 || ossys_shared_load32(region, 0) != ranks) {
            mpi_errno = failed("cannot open the ranks' shared memory");
            MPIR_ERR_CHECK(mpi_errno);
        }
    }
    /* (Rank 0 may not end before all have opened it: a region goes with its last handle.) */
    mpi_errno = MPIR_pmi_barrier();
    MPIR_ERR_CHECK(mpi_errno);
    for (int i = 0; i < ranks; i++) {
        if (i == me)
            continue;
        MPIDI_CH3I_VC *ch = &pg->vct[i].ch;
        ch->peer = i;
        ch->out = ring_at(me, i);
        ch->in = ring_at(i, me);
        /* (In use from the start, so that at the end every pair closes: one that had only heard from another and was
           not "active" would not answer when the other closes, which then waited for ever.) */
        MPIDI_CHANGE_VC_STATE(&pg->vct[i], ACTIVE);
    }
  fn_exit:
    return mpi_errno;
  fn_fail:
    goto fn_exit;
}

int MPIDI_CH3_VC_Init(MPIDI_VC_t * vc)
{
    memset(&vc->ch, 0, sizeof vc->ch);
    vc->ch.peer = -1;
    return MPI_SUCCESS;
}

/* (The device has agreed with the other side that no more will be sent.) */
int MPIDI_CH3_Connection_terminate(MPIDI_VC_t * vc)
{
    int moved;
    vc->ch.terminating = TRUE;
    return vc->ch.sendq_head ? MPI_SUCCESS : push(vc, &moved);
}

int MPIDI_CH3_Finalize(void)
{
    if (region >= 0)
        ossys_shared_close(region);
    region = -1;
    return MPI_SUCCESS;
}

int MPIDI_CH3_PG_Init(MPIDI_PG_t * pg) { return MPI_SUCCESS; }
int MPIDI_CH3_PG_Destroy(MPIDI_PG_t * pg) { return MPI_SUCCESS; }
int MPIDI_CH3_VC_Destroy(MPIDI_VC_t * vc) { return MPI_SUCCESS; }
int MPIDI_CH3_InitCompleted(void) { return MPI_SUCCESS; }

/* ---- One-sided operations: the device's own, by messages, which the rings keep in order ---- */

int MPIDI_CH3_Win_fns_init(MPIDI_CH3U_Win_fns_t * win_fns) { return MPI_SUCCESS; }
int MPIDI_CH3_Win_hooks_init(MPIDI_CH3U_Win_hooks_t * win_hooks) { return MPI_SUCCESS; }

int MPIDI_CH3_Win_pkt_orderings_init(MPIDI_CH3U_Win_pkt_ordering_t * win_pkt_orderings)
{
    win_pkt_orderings->am_flush_ordered = 1;
    return MPI_SUCCESS;
}
