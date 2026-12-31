/* MIT-SHM for Linux X clients (ADR 0137, step 2): Xossys's own implementation of the extension, BSD-3 as the rest of
   this DDX. The server is built with --disable-mitshm, so X.Org's Xext/shm.c, which maps a segment with shmat, is not
   in it: a program of OSSys's own cannot map memory it does not own (a WebAssembly program reaches only its own).

   A Linux program's System V segment is a region of the system's shared buffer (the Sync module's, ADR 0109), which
   Blink maps into the guest. The server reaches it by the client's pid, which the Net module recorded when the client
   connected (SO_PEERCRED), never a number the client sends: Sync's `shm-attach-peer` (sync 0.8.0; OSSys's call 1103,
   operation 14) gives a handle on the segment, if that pid's scope has it and its mode allows, and one on the scope's
   lock, the word Blink keeps while a thread writes shared memory (toolchains/ports/blink/src/shm.c). ShmPutImage reads
   the rows it names out of the region into the server's own memory under that lock, and ShmGetImage writes them in
   under it, so neither sees half of a client's instruction, nor a client thread's write-back overwrites the server's.

   The lock's discipline, as a native program's (toolchains/ports/blink/test/shmnative.c): taken in 1 ms slices; a
   holder whose word has bit 31 set (a Blink thread keeping it for a run of instructions) is sent SIGSTKFLT, which ends
   its run, every 16 ms; the server never sets bit 31, and never holds the lock while it waits for anything else. A
   holder that does not give it up within LOCK_LIMIT_MS (a client stopped by SIGSTOP in the middle of a run, or stuck)
   fails the request with BadShmSeg, the error the protocol gives for a segment that cannot be used, and the server
   carries on; the same holder found again is given only a short wait, so a stopped client costs the server one wait.

   What is offered (MIT-SHM 1.1, as X.Org's server reports without passing descriptors): QueryVersion (shared pixmaps
   reported as not supported), Attach, Detach, PutImage (with its completion event), GetImage; CreatePixmap is
   BadImplementation (a pixmap in a region would need a copy round each drawing request); AttachFd and CreateSegment
   (1.2) are not there (BadRequest). The extension is listed only for Linux programs' clients (a process run by
   Blink): OSSys's own programs cannot make a segment (shmget fails), and some (GTK 2, mpv's x11 output) would warn
   when theirs failed, so to them the server is as before. A confined client may read only its own drawables (as
   GetImage). Clients that do not use the extension pay nothing but a comparison at QueryExtension and
   ListExtensions. */
#ifdef HAVE_DIX_CONFIG_H
#include <dix-config.h>
#endif
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
#include <ossys/shared.h>
#include <X11/X.h>
#include <X11/Xproto.h>
#include <X11/extensions/shmproto.h>
#include "misc.h"
#include "os.h"
#include "dixstruct.h"
#include "extnsionst.h"
#include "resource.h"
#include "scrnintstr.h"
#include "windowstr.h"
#include "pixmapstr.h"
#include "gcstruct.h"
#include "servermd.h"
#include "privates.h"
#include "swaprep.h"

__attribute__((import_module("ossys"), import_name("shared_lock"))) int __ossys_shared_lock(int, uint32_t, int, int);
__attribute__((import_module("ossys"), import_name("shared_unlock"))) int __ossys_shared_unlock(int, uint32_t);

/* OSSys's region call's operation for the X server (packages/personalities/src/posix.ts, REGION.SHMPEER). */
#define SHARED_PEER 14
/* The lock word (toolchains/ports/blink/src/shm.c): the holder's pid, bit 30 while a waiter sleeps, bit 31 while a
   Blink thread keeps it for a run. */
#define LOCK_HOLDER 0x3fffffff
#define LOCK_RUN    0x80000000u
/* How long a request waits for a client's lock before it fails, and for a holder it gave up on before. */
#define LOCK_LIMIT_MS 500
#define LOCK_AGAIN_MS 20

Bool xossys_confined_client(ClientPtr client);
void xossys_shm_init(void);

typedef struct { int seg, lock; uint32_t size; Bool readonly; } SegRec;

static ExtensionEntry *shm_ext;
static RESTYPE seg_type;
static int (*query_extension)(ClientPtr), (*list_extensions)(ClientPtr);
static DevPrivateKeyRec linux_key;
/* The holder last given up on: a second wait for it is short. */
static int stuck_holder;
/* The server's copy of an image on its way to or from a segment. */
static char *buf;
static size_t buf_size;

static int peer_pid(ClientPtr client) {
  struct ucred cred;
  socklen_t n = sizeof cred;
  int fd = GetClientFd(client);
  return fd >= 0 && getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &cred, &n) == 0 ? cred.pid : 0;
}

/* Whether the client is a Linux program's (its process Blink's, by /proc/<pid>/cmdline): asked once a client. */
static Bool linux_client(ClientPtr client) {
  void *mark = dixLookupPrivate(&client->devPrivates, &linux_key);
  intptr_t known = (intptr_t)mark;
  if (!known) {
    char path[32], arg[256] = "";
    int pid = peer_pid(client), fd;
    ssize_t n = 0;
    snprintf(path, sizeof path, "/proc/%d/cmdline", pid);
    if (pid > 0 && (fd = open(path, O_RDONLY | O_CLOEXEC)) >= 0) {
      n = read(fd, arg, sizeof arg - 1);
      close(fd);
    }
    arg[n > 0 ? n : 0] = 0;
    const char *leaf = strrchr(arg, '/');
    known = !strcmp(leaf ? leaf + 1 : arg, "blink") ? 1 : 2;
    dixSetPrivate(&client->devPrivates, &linux_key, (void *)known);
  }
  return known == 1;
}

/* QueryExtension and ListExtensions: MIT-SHM is not there for a client that is not a Linux program's. */
static int hidden_from(ClientPtr client, int (*proc)(ClientPtr)) {
  int base, r;
  if (!shm_ext || linux_client(client)) return proc(client);
  base = shm_ext->base;
  shm_ext->base = 0;  /* (dix's ExtensionAvailable: an extension with no base is not there) */
  r = proc(client);
  shm_ext->base = base;
  return r;
}
static int guard_query_extension(ClientPtr client) { return hidden_from(client, query_extension); }
static int guard_list_extensions(ClientPtr client) { return hidden_from(client, list_extensions); }

/* The client's lock, taken; FALSE if its holder kept it past the limit. */
static Bool take_lock(SegRec *s) {
  int me = getpid(), holder;
  unsigned w;
  CARD32 start = GetTimeInMillis();
  for (int tries = 0;; ++tries) {
    if (!(holder = __ossys_shared_lock(s->lock, 0, me, 1))) {
      stuck_holder = 0;
      return TRUE;
    }
    w = (unsigned)ossys_shared_load32(s->lock, 0);
    if ((int)(w & LOCK_HOLDER) == holder) {
      /* (A holder found dead has the lock taken from it, as Blink takes it; looked for at once, then every 100 ms.) */
      int dead = (w & LOCK_RUN) ? !(tries & 15) && kill(holder, SIGSTKFLT) == -1 && errno == ESRCH
                                : (tries == 0 || tries % 100 == 99) && kill(holder, 0) == -1 && errno == ESRCH;
      if (dead && (unsigned)ossys_shared_cas32(s->lock, 0, (int)w, me) == w) {
        stuck_holder = 0;
        return TRUE;
      }
    }
    if (GetTimeInMillis() - start >= (holder == stuck_holder ? LOCK_AGAIN_MS : LOCK_LIMIT_MS)) {
      stuck_holder = holder;
      return FALSE;
    }
  }
}

static char *room(size_t n) {
  if (n > buf_size) {
    char *b = realloc(buf, n);
    if (!b) return NULL;
    buf = b;
    buf_size = n;
  }
  return buf;
}

static int seg_error(ClientPtr client, XID id) {
  client->errorValue = id;
  return shm_ext->errorBase + BadShmSeg;
}

static int seg_gone(void *value, XID id) {
  SegRec *s = value;
  ossys_shared_close(s->seg);
  ossys_shared_close(s->lock);
  free(s);
  return Success;
}

static int ProcShmQueryVersion(ClientPtr client) {
  xShmQueryVersionReply rep = {
    .type = X_Reply, .sharedPixmaps = xFalse, .sequenceNumber = client->sequence, .length = 0,
    .majorVersion = 1, .minorVersion = 1, .uid = geteuid(), .gid = getegid(), .pixmapFormat = 0,
  };
  REQUEST_SIZE_MATCH(xShmQueryVersionReq);
  if (client->swapped) {
    swaps(&rep.sequenceNumber);
    swaps(&rep.majorVersion);
    swaps(&rep.minorVersion);
    swaps(&rep.uid);
    swaps(&rep.gid);
  }
  WriteToClient(client, sizeof rep, &rep);
  return Success;
}

static int ProcShmAttach(ClientPtr client) {
  REQUEST(xShmAttachReq);
  SegRec *s;
  int pid, lock = -1, seg;
  REQUEST_SIZE_MATCH(xShmAttachReq);
  LEGAL_NEW_RESOURCE(stuff->shmseg, client);
  if (stuff->readOnly != xTrue && stuff->readOnly != xFalse) {
    client->errorValue = stuff->readOnly;
    return BadValue;
  }
  if ((pid = peer_pid(client)) <= 0 || (seg = (int)syscall(OSSYS_SYS_SHARED, SHARED_PEER, pid, (int)stuff->shmid, !stuff->readOnly, &lock)) < 0)
    return BadAccess;
  if (!(s = malloc(sizeof *s))) {
    ossys_shared_close(seg);
    ossys_shared_close(lock);
    return BadAlloc;
  }
  *s = (SegRec){ .seg = seg, .lock = lock, .size = (uint32_t)ossys_shared_size(seg), .readonly = stuff->readOnly };
  return AddResource(stuff->shmseg, seg_type, s) ? Success : BadAlloc;
}

static int ProcShmDetach(ClientPtr client) {
  REQUEST(xShmDetachReq);
  void *s;
  int r;
  REQUEST_SIZE_MATCH(xShmDetachReq);
  if ((r = dixLookupResourceByType(&s, stuff->shmseg, seg_type, client, DixReadAccess)) != Success) return r;
  FreeResource(stuff->shmseg, RT_NONE);
  return Success;
}

/* The image's rows, now in the server's memory, drawn as X.Org's ShmPutImage draws them: straight by PutImage where
   the request's rectangle allows it, else through a scratch pixmap. */
static void put(DrawablePtr d, GCPtr gc, xShmPutImageReq *r, int h, int sy, long length, char *data) {
  int depth = r->depth, format = r->format, w = r->totalWidth, sx = r->srcX, sw = r->srcWidth, sh = r->srcHeight;
  PixmapPtr p;
  if (((format == ZPixmap && sx == 0) ||
       (format != ZPixmap && sx < screenInfo.bitmapScanlinePad && (format == XYBitmap || (sy == 0 && sh == h)))) &&
      sx + sw == w) {
    (*gc->ops->PutImage)(d, gc, depth, r->dstX, r->dstY, w, sh, sx, format, data + sy * length);
  } else if (format == ZPixmap || (format == XYPixmap && depth == 1)) {
    if (!(p = GetScratchPixmapHeader(d->pScreen, w, h, depth, BitsPerPixel(depth), PixmapBytePad(w, depth), data))) return;
    (*gc->ops->CopyArea)(&p->drawable, d, gc, sx, sy, sw, sh, r->dstX, r->dstY);
    FreeScratchPixmapHeader(p);
  } else {
    GCPtr g = GetScratchGC(depth, d->pScreen);
    if (!g) return;
    if (!(p = (*d->pScreen->CreatePixmap)(d->pScreen, sw, sh, depth, CREATE_PIXMAP_USAGE_SCRATCH))) {
      FreeScratchGC(g);
      return;
    }
    ValidateGC(&p->drawable, g);
    (*g->ops->PutImage)(&p->drawable, g, depth, -sx, -sy, w, h, 0, format == XYPixmap ? XYPixmap : ZPixmap, data);
    FreeScratchGC(g);
    if (format == XYBitmap)
      (*gc->ops->CopyPlane)(&p->drawable, d, gc, 0, 0, sw, sh, r->dstX, r->dstY, 1L);
    else
      (*gc->ops->CopyArea)(&p->drawable, d, gc, 0, 0, sw, sh, r->dstX, r->dstY);
    (*d->pScreen->DestroyPixmap)(p);
  }
}

static int ProcShmPutImage(ClientPtr client) {
  REQUEST(xShmPutImageReq);
  DrawablePtr d;
  GCPtr pGC;
  SegRec *s;
  long length;
  int r, h, sy;
  uint32_t from, bytes;
  char *data;
  REQUEST_SIZE_MATCH(xShmPutImageReq);
  VALIDATE_DRAWABLE_AND_GC(stuff->drawable, d, DixWriteAccess);
  if ((r = dixLookupResourceByType((void **)&s, stuff->shmseg, seg_type, client, DixReadAccess)) != Success) return r;
  if (stuff->offset > s->size) {
    client->errorValue = stuff->offset;
    return BadValue;
  }
  if (stuff->sendEvent != xTrue && stuff->sendEvent != xFalse) return BadValue;
  if (stuff->format == XYBitmap) {
    if (stuff->depth != 1) return BadMatch;
    length = PixmapBytePad(stuff->totalWidth, 1);
  } else if (stuff->format == XYPixmap) {
    if (d->depth != stuff->depth) return BadMatch;
    length = PixmapBytePad(stuff->totalWidth, 1) * stuff->depth;
  } else if (stuff->format == ZPixmap) {
    if (d->depth != stuff->depth) return BadMatch;
    length = PixmapBytePad(stuff->totalWidth, stuff->depth);
  } else {
    client->errorValue = stuff->format;
    return BadValue;
  }
  if (stuff->totalHeight != 0 && length > (long)(s->size - stuff->offset) / stuff->totalHeight) {
    client->errorValue = stuff->totalWidth;
    return BadValue;
  }
  if (stuff->srcX > stuff->totalWidth) { client->errorValue = stuff->srcX; return BadValue; }
  if (stuff->srcY > stuff->totalHeight) { client->errorValue = stuff->srcY; return BadValue; }
  if (stuff->srcX + stuff->srcWidth > stuff->totalWidth) { client->errorValue = stuff->srcWidth; return BadValue; }
  if (stuff->srcY + stuff->srcHeight > stuff->totalHeight) { client->errorValue = stuff->srcHeight; return BadValue; }
  /* Only the rows named, but every plane of an XYPixmap of more than one (each plane is all the rows). */
  if (stuff->format == XYPixmap && stuff->depth > 1) {
    from = stuff->offset, bytes = length * stuff->totalHeight, h = stuff->totalHeight, sy = stuff->srcY;
  } else {
    from = stuff->offset + stuff->srcY * length, bytes = length * stuff->srcHeight, h = stuff->srcHeight, sy = 0;
  }
  if (bytes) {
    if (!(data = room(bytes))) return BadAlloc;
    if (!take_lock(s)) return seg_error(client, stuff->shmseg);
    r = ossys_shared_read(s->seg, from, data, bytes);
    __ossys_shared_unlock(s->lock, 0);
    if (r < 0) return seg_error(client, stuff->shmseg);
    put(d, pGC, stuff, h, sy, length, data);
  }
  if (stuff->sendEvent) {
    xShmCompletionEvent ev = {
      .type = shm_ext->eventBase + ShmCompletion, .drawable = stuff->drawable, .minorEvent = X_ShmPutImage,
      .majorEvent = shm_ext->base, .shmseg = stuff->shmseg, .offset = stuff->offset,
    };
    WriteEventsToClient(client, 1, (xEvent *)&ev);
  }
  return Success;
}

static int ProcShmGetImage(ClientPtr client) {
  REQUEST(xShmGetImageReq);
  DrawablePtr d;
  SegRec *s;
  long length, per = 0;
  Mask plane = 0;
  VisualID visual = None;
  int r;
  char *data;
  REQUEST_SIZE_MATCH(xShmGetImageReq);
  if (stuff->format != XYPixmap && stuff->format != ZPixmap) {
    client->errorValue = stuff->format;
    return BadValue;
  }
  if ((r = dixLookupDrawable(&d, stuff->drawable, client, 0, DixReadAccess)) != Success) return r;
  /* (A confined client reads only its own drawables, as with GetImage.) */
  if (xossys_confined_client(client) && CLIENT_ID(stuff->drawable) != client->index) return BadAccess;
  if ((r = dixLookupResourceByType((void **)&s, stuff->shmseg, seg_type, client, DixReadAccess)) != Success) return r;
  if (s->readonly) return BadAccess;
  if (stuff->offset > s->size) {
    client->errorValue = stuff->offset;
    return BadValue;
  }
  if (d->type == DRAWABLE_WINDOW) {
    WindowPtr w = (WindowPtr)d;
    int bw = wBorderWidth(w);
    if (!w->realized || d->x + stuff->x < 0 || d->x + stuff->x + (int)stuff->width > d->pScreen->width ||
        d->y + stuff->y < 0 || d->y + stuff->y + (int)stuff->height > d->pScreen->height ||
        stuff->x < -bw || stuff->x + (int)stuff->width > bw + (int)d->width ||
        stuff->y < -bw || stuff->y + (int)stuff->height > bw + (int)d->height)
      return BadMatch;
    visual = wVisual(w);
    d->pScreen->SourceValidate(d, stuff->x, stuff->y, stuff->width, stuff->height, IncludeInferiors);
  } else if (stuff->x < 0 || stuff->x + (int)stuff->width > d->width || stuff->y < 0 || stuff->y + (int)stuff->height > d->height) {
    return BadMatch;
  }
  if (stuff->format == ZPixmap) {
    length = PixmapBytePad(stuff->width, d->depth) * stuff->height;
  } else {
    per = PixmapBytePad(stuff->width, 1) * stuff->height;
    plane = ((Mask)1) << (d->depth - 1);
    length = per * Ones(stuff->planeMask & (plane | (plane - 1)));
  }
  if (length > (long)(s->size - stuff->offset)) {
    client->errorValue = stuff->offset;
    return BadValue;
  }
  if (length) {
    if (!(data = room(length))) return BadAlloc;
    if (stuff->format == ZPixmap) {
      (*d->pScreen->GetImage)(d, stuff->x, stuff->y, stuff->width, stuff->height, stuff->format, stuff->planeMask, data);
    } else {
      char *at = data;
      for (; plane; plane >>= 1)
        if (stuff->planeMask & plane) {
          (*d->pScreen->GetImage)(d, stuff->x, stuff->y, stuff->width, stuff->height, stuff->format, plane, at);
          at += per;
        }
    }
    if (!take_lock(s)) return seg_error(client, stuff->shmseg);
    r = ossys_shared_write(s->seg, stuff->offset, data, length);
    __ossys_shared_unlock(s->lock, 0);
    if (r < 0) return seg_error(client, stuff->shmseg);
  }
  xShmGetImageReply rep = { .type = X_Reply, .sequenceNumber = client->sequence, .length = 0, .visual = visual, .depth = d->depth, .size = length };
  if (client->swapped) {
    swaps(&rep.sequenceNumber);
    swapl(&rep.visual);
    swapl(&rep.size);
  }
  WriteToClient(client, sizeof rep, &rep);
  return Success;
}

static int ProcShmDispatch(ClientPtr client) {
  REQUEST(xReq);
  switch (stuff->data) {
  case X_ShmQueryVersion: return ProcShmQueryVersion(client);
  case X_ShmAttach: return ProcShmAttach(client);
  case X_ShmDetach: return ProcShmDetach(client);
  case X_ShmPutImage: return ProcShmPutImage(client);
  case X_ShmGetImage: return ProcShmGetImage(client);
  case X_ShmCreatePixmap: return BadImplementation;  /* (shared pixmaps are not offered) */
  default: return BadRequest;
  }
}

/* A client of the other byte order (none on OSSys, whose programs and Blink's guests are all little-endian; kept for
   the protocol's sake): its request's fields swapped in place, then as any other. */
static int SProcShmDispatch(ClientPtr client) {
  xReq *req = (xReq *)client->requestBuffer;
  swaps(&req->length);
  switch (req->data) {
  case X_ShmQueryVersion: return ProcShmQueryVersion(client);
  case X_ShmAttach: {
    REQUEST(xShmAttachReq);
    REQUEST_SIZE_MATCH(xShmAttachReq);
    swapl(&stuff->shmseg);
    swapl(&stuff->shmid);
    return ProcShmAttach(client);
  }
  case X_ShmDetach: {
    REQUEST(xShmDetachReq);
    REQUEST_SIZE_MATCH(xShmDetachReq);
    swapl(&stuff->shmseg);
    return ProcShmDetach(client);
  }
  case X_ShmPutImage: {
    REQUEST(xShmPutImageReq);
    REQUEST_SIZE_MATCH(xShmPutImageReq);
    swapl(&stuff->drawable); swapl(&stuff->gc);
    swaps(&stuff->totalWidth); swaps(&stuff->totalHeight); swaps(&stuff->srcX); swaps(&stuff->srcY);
    swaps(&stuff->srcWidth); swaps(&stuff->srcHeight); swaps(&stuff->dstX); swaps(&stuff->dstY);
    swapl(&stuff->shmseg); swapl(&stuff->offset);
    return ProcShmPutImage(client);
  }
  case X_ShmGetImage: {
    REQUEST(xShmGetImageReq);
    REQUEST_SIZE_MATCH(xShmGetImageReq);
    swapl(&stuff->drawable); swaps(&stuff->x); swaps(&stuff->y); swaps(&stuff->width); swaps(&stuff->height);
    swapl(&stuff->planeMask); swapl(&stuff->shmseg); swapl(&stuff->offset);
    return ProcShmGetImage(client);
  }
  case X_ShmCreatePixmap: return BadImplementation;
  default: return BadRequest;
  }
}

static void SShmCompletionEvent(xShmCompletionEvent *from, xShmCompletionEvent *to) {
  to->type = from->type;
  cpswaps(from->sequenceNumber, to->sequenceNumber);
  cpswapl(from->drawable, to->drawable);
  cpswaps(from->minorEvent, to->minorEvent);
  to->majorEvent = from->majorEvent;
  cpswapl(from->shmseg, to->shmseg);
  cpswapl(from->offset, to->offset);
}

/* Each generation, from InitInput (the extensions are set up by then). */
void xossys_shm_init(void) {
  shm_ext = NULL;
  if (!dixRegisterPrivateKey(&linux_key, PRIVATE_CLIENT, 0) || !(seg_type = CreateNewResourceType(seg_gone, "ShmSeg")) ||
      !(shm_ext = AddExtension(SHMNAME, ShmNumberEvents, ShmNumberErrors, ProcShmDispatch, SProcShmDispatch, NULL, StandardMinorOpcode))) {
    ErrorF("Xossys: MIT-SHM is not offered\n");
    return;
  }
  SetResourceTypeErrorValue(seg_type, shm_ext->errorBase + BadShmSeg);
  EventSwapVector[shm_ext->eventBase] = (EventSwapPtr)SShmCompletionEvent;
  if (ProcVector[X_QueryExtension] != guard_query_extension) {
    query_extension = ProcVector[X_QueryExtension];
    ProcVector[X_QueryExtension] = guard_query_extension;
    list_extensions = ProcVector[X_ListExtensions];
    ProcVector[X_ListExtensions] = guard_list_extensions;
  }
}
