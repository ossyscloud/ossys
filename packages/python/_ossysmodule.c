/* _ossys: the bridge between Python and OSSys interface calls. Built into the interpreter.
   It does one thing: make a raw call on a handle and return the status and reply bytes.
   The typed API (lookup, stubs, encoding) is the pure-Python `ossys` package on top. */
#define PY_SSIZE_T_CLEAN
#include <Python.h>

__attribute__((import_module("ossys"), import_name("call")))
int __ossys_call(unsigned method, unsigned handle, const void *args, unsigned len);
__attribute__((import_module("ossys"), import_name("reply_size")))
unsigned __ossys_reply_size(void);
__attribute__((import_module("ossys"), import_name("reply_read")))
void __ossys_reply_read(void *out);

__attribute__((import_module("ossys"), import_name("fd_handle")))
int __ossys_fd_handle(int fd);

PyDoc_STRVAR(call_doc,
"call(method_id, handle, args) -> (status, reply)\n\n"
"Makes one interface call. `args` is the encoded arguments; `status` is 0 for success\n"
"and `reply` the encoded result (or, on failure, a message).");

/* Route b, as the C runtime (packages/c/ossys.c) takes it: a call whose wait the kernel cut short
   because the process is being frozen answers "signalled" (8), with how long it had waited (u32, milliseconds). The
   freeze is taken at a system call that does nothing (CPython here has Asyncify throughout, so every frame of the
   interpreter is saved with it: the GIL, pending signals and the Python frames are all in linear memory), and once the
   process carries on (thawed, or the freeze given up) the call is made again, its timeout (where ossys.timed said it
   is) less the time already waited. The kernel answers so only to a program that exports this function. */
#include <sched.h>
#include <stdlib.h>
#define SIGNALLED 8
static _Thread_local unsigned timed;

/* (In a frame of its own, ended before the freeze, and the reply wiped once read: a freeze that changed nothing
   leaves no trace of how long the call had waited, and the process's memory is as it was before.) */
__attribute__((noinline)) static void
shorten(unsigned char *args, unsigned len, unsigned from_end)
{
    /* (The reply: how long it had waited, then the method's own answer, which is not wanted here.) */
    unsigned char small[64];
    unsigned waited = 0, size = __ossys_reply_size();
    unsigned char *said = size < 4 ? NULL : size <= sizeof small ? small : malloc(size);
    if (said) {
        __ossys_reply_read(said);
        memcpy(&waited, said, 4);
        explicit_bzero(said, size);
        if (said != small)
            free(said);
    }
    if (args && from_end >= 4 && from_end <= len) {
        int t;
        memcpy(&t, args + len - from_end, 4);
        if (t > 0) { t = (unsigned)t > waited ? t - (int)waited : 0; memcpy(args + len - from_end, &t, 4); }
    }
}

/* Whether a call has a timeout to shorten: a positive one where ossys.timed said it is. */
static int
timeout(const void *args, unsigned len, unsigned from_end)
{
    int t = 0;
    if (from_end >= 4 && from_end <= len)
        memcpy(&t, (const unsigned char *)args + len - from_end, 4);
    return t > 0;
}

__attribute__((noinline, cold, export_name("__ossys_call_signalled"))) void
__ossys_call_signalled(unsigned char *args, unsigned len, unsigned from_end)
{
    shorten(args, len, from_end);
    sched_yield();
}

PyDoc_STRVAR(timed_doc,
"timed(from_end)\n\n"
"Says that the next call on a handle (not the kernel core's) has its timeout, an s32 in milliseconds, `from_end`\n"
"bytes before the end of its arguments: made again after a freeze, it waits only for what was left.");

static PyObject *
ossys_timed(PyObject *self, PyObject *args)
{
    unsigned int from_end;
    if (!PyArg_ParseTuple(args, "I", &from_end))
        return NULL;
    timed = from_end;
    Py_RETURN_NONE;
}

static PyObject *
ossys_call(PyObject *self, PyObject *args)
{
    unsigned int method, handle;
    Py_buffer buf;
    if (!PyArg_ParseTuple(args, "IIy*", &method, &handle, &buf))
        return NULL;
    /* (The kernel core's calls, by which methods are found, leave a mark for the call they are made for.) */
    unsigned from_end = timed;
    if (handle != 0)
        timed = 0;
    /* Other threads run while the call waits (an application's main thread waits for events
       there). Safe: each thread makes its calls on its own ring and its own personality keeps
       the reply it reads below. */
    int status;
    const void *made = buf.buf;
    unsigned char *copy = NULL;
    Py_BEGIN_ALLOW_THREADS
    for (;;) {
        status = __ossys_call(method, handle, made, (unsigned)buf.len);
        if (status != SIGNALLED)
            break;
        /* (A timeout to shorten is changed in a copy: the caller's bytes stay as they were. Only a timeout to
           shorten: a call without one is made again exactly as at the first freeze, and memory is as it was then.) */
        if (!copy && timeout(buf.buf, (unsigned)buf.len, from_end) && (copy = malloc(buf.len ? buf.len : 1))) {
            memcpy(copy, buf.buf, buf.len);
            made = copy;
        }
        __ossys_call_signalled(copy, (unsigned)buf.len, from_end);
    }
    Py_END_ALLOW_THREADS
    free(copy);
    PyBuffer_Release(&buf);
    PyObject *reply = PyBytes_FromStringAndSize(NULL, (Py_ssize_t)__ossys_reply_size());
    if (reply == NULL)
        return NULL;
    __ossys_reply_read(PyBytes_AS_STRING(reply));
    return Py_BuildValue("(iN)", status, reply);
}

PyDoc_STRVAR(fd_handle_doc,
"fd_handle(fd) -> int\n\n"
"The OSSys handle number behind an open file descriptor.");

static PyObject *
ossys_fd_handle(PyObject *self, PyObject *args)
{
    int fd;
    if (!PyArg_ParseTuple(args, "i", &fd))
        return NULL;
    int handle = __ossys_fd_handle(fd);
    if (handle < 0) {
        errno = EBADF;
        return PyErr_SetFromErrno(PyExc_OSError);
    }
    return PyLong_FromLong(handle);
}

/* Pixel surfaces (packages/c/include/ossys/surface.h says what each does). The
   personality copies a present out of the process's own memory: here that is the buffer the
   caller passes, so a bytearray drawn in by Python is presented with no copy of ours. The typed
   API is ossys.wimp.Surface. */
__attribute__((import_module("ossys"), import_name("surface_create")))
int __ossys_surface_create(int width, int height, int format);
__attribute__((import_module("ossys"), import_name("surface_present")))
int __ossys_surface_present(int token, const void *pixels, int stride, const int *rects, int n);
__attribute__((import_module("ossys"), import_name("surface_wait")))
int __ossys_surface_wait(int token, int present, int timeout_ms);
__attribute__((import_module("ossys"), import_name("surface_state")))
int __ossys_surface_state(int token);
__attribute__((import_module("ossys"), import_name("surface_frames")))
int __ossys_surface_frames(int token);
__attribute__((import_module("ossys"), import_name("surface_free")))
int __ossys_surface_free(int token);

/* A negative errno from the personality as OSError; otherwise the number. */
static PyObject *
surface_result(int r)
{
    if (r < 0) {
        errno = -r;
        return PyErr_SetFromErrno(PyExc_OSError);
    }
    return PyLong_FromLong(r);
}

PyDoc_STRVAR(surface_create_doc,
"surface_create(width, height, format) -> token\n\n"
"A new pixel surface (format 0 RGBX, 1 BGRX). OSError if there is no screen to take it.");

static PyObject *
ossys_surface_create(PyObject *self, PyObject *args)
{
    int width, height, format;
    if (!PyArg_ParseTuple(args, "iii", &width, &height, &format))
        return NULL;
    int r;
    Py_BEGIN_ALLOW_THREADS  /* it waits (briefly) for the host to say it has the buffer */
    r = __ossys_surface_create(width, height, format);
    Py_END_ALLOW_THREADS
    return surface_result(r);
}

PyDoc_STRVAR(surface_present_doc,
"surface_present(token, pixels, stride, rects) -> number\n\n"
"Copies each rectangle (x, y, width, height) of `pixels` (a buffer, `stride` bytes to a row)\n"
"into the surface and presents them. Every rectangle must lie within the buffer.");

static PyObject *
ossys_surface_present(PyObject *self, PyObject *args)
{
    int token, stride;
    Py_buffer buf;
    PyObject *list;
    if (!PyArg_ParseTuple(args, "iy*iO", &token, &buf, &stride, &list))
        return NULL;
    PyObject *seq = PySequence_Fast(list, "rects must be a sequence of (x, y, width, height)");
    int *rects = NULL;
    Py_ssize_t n = seq ? PySequence_Fast_GET_SIZE(seq) : 0;
    if (seq && (n < 1 || n > 4096 || stride < 0)) {
        PyErr_SetString(PyExc_ValueError, "1 to 4096 rectangles, and a stride of 0 or more");
        goto fail;
    }
    if (seq && !(rects = PyMem_New(int, n * 4))) {
        PyErr_NoMemory();
        goto fail;
    }
    for (Py_ssize_t i = 0; seq && i < n; i++) {
        PyObject *r = PySequence_Fast_GET_ITEM(seq, i);
        int *at = rects + i * 4;
        if (!PyArg_ParseTuple(r, "iiii", at, at + 1, at + 2, at + 3))
            goto fail;
        /* The last byte the personality would read must be in the buffer (it clips to the surface first, which only makes less). */
        long long x = at[0] < 0 ? 0 : at[0], y = at[1] < 0 ? 0 : at[1];
        long long w = (long long)at[0] + at[2] - x, h = (long long)at[1] + at[3] - y;
        if (w > 0 && h > 0 && (y + h - 1) * stride + (x + w) * 4 > (long long)buf.len) {
            PyErr_SetString(PyExc_ValueError, "a rectangle reaches past the end of the pixels");
            goto fail;
        }
    }
    if (!seq)
        goto fail;
    int r = __ossys_surface_present(token, buf.buf, stride, rects, (int)n);
    PyMem_Free(rects);
    Py_DECREF(seq);
    PyBuffer_Release(&buf);
    return surface_result(r);
fail:
    PyMem_Free(rects);
    Py_XDECREF(seq);
    PyBuffer_Release(&buf);
    return NULL;
}

PyDoc_STRVAR(surface_wait_doc,
"surface_wait(token, number, timeout_ms) -> bool\n\n"
"Waits until the screen has taken present `number` (True), or the time ran out (False).");

static PyObject *
ossys_surface_wait(PyObject *self, PyObject *args)
{
    int token, number, ms;
    if (!PyArg_ParseTuple(args, "iii", &token, &number, &ms))
        return NULL;
    int r;
    Py_BEGIN_ALLOW_THREADS
    r = __ossys_surface_wait(token, number, ms);
    Py_END_ALLOW_THREADS
    if (r < 0)
        return surface_result(r);
    return PyBool_FromLong(r);
}

static PyObject *
ossys_surface_state(PyObject *self, PyObject *args)
{
    int token;
    if (!PyArg_ParseTuple(args, "i", &token))
        return NULL;
    return surface_result(__ossys_surface_state(token));
}

static PyObject *
ossys_surface_frames(PyObject *self, PyObject *args)
{
    int token;
    if (!PyArg_ParseTuple(args, "i", &token))
        return NULL;
    return surface_result(__ossys_surface_frames(token));
}

static PyObject *
ossys_surface_free(PyObject *self, PyObject *args)
{
    int token;
    if (!PyArg_ParseTuple(args, "i", &token))
        return NULL;
    return surface_result(__ossys_surface_free(token));
}

/* Shared regions (packages/c/include/ossys/shared.h says what each does): parts of the buffer
   the system shares between processes, reached through the personality's imports with no kernel call, and
   made, opened, closed, waited on and woken by OSSys's system call 1103. The typed API is ossys.shared.Region,
   which checks offsets before the atomic calls (a bad one is a fault, as a bad pointer would be). */
#include <unistd.h>
__attribute__((import_module("ossys"), import_name("shared_read")))
int __ossys_shared_read(int handle, unsigned offset, void *to, unsigned length);
__attribute__((import_module("ossys"), import_name("shared_write")))
int __ossys_shared_write(int handle, unsigned offset, const void *from, unsigned length);
__attribute__((import_module("ossys"), import_name("shared_load32")))
int __ossys_shared_load32(int handle, unsigned offset);
__attribute__((import_module("ossys"), import_name("shared_store32")))
int __ossys_shared_store32(int handle, unsigned offset, int value);
__attribute__((import_module("ossys"), import_name("shared_add32")))
int __ossys_shared_add32(int handle, unsigned offset, int value);
__attribute__((import_module("ossys"), import_name("shared_cas32")))
int __ossys_shared_cas32(int handle, unsigned offset, int expected, int value);

#define SHARED_CALL 1103
enum { SHARED_CREATE, SHARED_OPEN, SHARED_CLOSE, SHARED_TOKEN, SHARED_SIZE, SHARED_WAIT, SHARED_WAKE };

static PyObject *
shared_result(long r)
{
    if (r < 0)
        return PyErr_SetFromErrno(PyExc_OSError);
    return PyLong_FromLong(r);
}

static PyObject *
ossys_shared_create(PyObject *self, PyObject *args)
{
    unsigned int size;
    if (!PyArg_ParseTuple(args, "I", &size))
        return NULL;
    return shared_result(syscall(SHARED_CALL, SHARED_CREATE, size));
}

static PyObject *
ossys_shared_open(PyObject *self, PyObject *args)
{
    const char *token;
    if (!PyArg_ParseTuple(args, "s", &token))
        return NULL;
    return shared_result(syscall(SHARED_CALL, SHARED_OPEN, token));
}

static PyObject *
ossys_shared_close(PyObject *self, PyObject *args)
{
    int handle;
    if (!PyArg_ParseTuple(args, "i", &handle))
        return NULL;
    return shared_result(syscall(SHARED_CALL, SHARED_CLOSE, handle));
}

static PyObject *
ossys_shared_size(PyObject *self, PyObject *args)
{
    int handle;
    if (!PyArg_ParseTuple(args, "i", &handle))
        return NULL;
    return shared_result(syscall(SHARED_CALL, SHARED_SIZE, handle));
}

static PyObject *
ossys_shared_token(PyObject *self, PyObject *args)
{
    int handle;
    char token[33];
    if (!PyArg_ParseTuple(args, "i", &handle))
        return NULL;
    if (syscall(SHARED_CALL, SHARED_TOKEN, handle, token) < 0)
        return PyErr_SetFromErrno(PyExc_OSError);
    return PyUnicode_FromStringAndSize(token, 32);
}

static PyObject *
ossys_shared_read(PyObject *self, PyObject *args)
{
    int handle;
    unsigned int offset, length;
    if (!PyArg_ParseTuple(args, "iII", &handle, &offset, &length))
        return NULL;
    PyObject *out = PyBytes_FromStringAndSize(NULL, length);
    if (!out)
        return NULL;
    int r = __ossys_shared_read(handle, offset, PyBytes_AS_STRING(out), length);
    if (r < 0) {
        Py_DECREF(out);
        errno = -r;
        return PyErr_SetFromErrno(PyExc_OSError);
    }
    return out;
}

static PyObject *
ossys_shared_write(PyObject *self, PyObject *args)
{
    int handle;
    unsigned int offset;
    Py_buffer buf;
    if (!PyArg_ParseTuple(args, "iIy*", &handle, &offset, &buf))
        return NULL;
    int r = __ossys_shared_write(handle, offset, buf.buf, (unsigned)buf.len);
    PyBuffer_Release(&buf);
    if (r < 0) {
        errno = -r;
        return PyErr_SetFromErrno(PyExc_OSError);
    }
    Py_RETURN_NONE;
}

static PyObject *
ossys_shared_load(PyObject *self, PyObject *args)
{
    int handle;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iI", &handle, &offset))
        return NULL;
    return PyLong_FromLong(__ossys_shared_load32(handle, offset));
}

static PyObject *
ossys_shared_store(PyObject *self, PyObject *args)
{
    int handle, value;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iIi", &handle, &offset, &value))
        return NULL;
    __ossys_shared_store32(handle, offset, value);
    Py_RETURN_NONE;
}

static PyObject *
ossys_shared_add(PyObject *self, PyObject *args)
{
    int handle, value;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iIi", &handle, &offset, &value))
        return NULL;
    return PyLong_FromLong(__ossys_shared_add32(handle, offset, value));
}

static PyObject *
ossys_shared_cas(PyObject *self, PyObject *args)
{
    int handle, expected, value;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iIii", &handle, &offset, &expected, &value))
        return NULL;
    return PyLong_FromLong(__ossys_shared_cas32(handle, offset, expected, value));
}

PyDoc_STRVAR(shared_wait_doc,
"shared_wait(handle, offset, expected, timeout_ms=-1) -> 0 | 1 | 2\n\n"
"Waits while the word at `offset` holds `expected`: 0 when woken (or a signal came), 1 if it did\n"
"not hold it, 2 if the time ran out. Other threads run meanwhile.");

static PyObject *
ossys_shared_wait(PyObject *self, PyObject *args)
{
    int handle, expected, timeout = -1;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iIi|i", &handle, &offset, &expected, &timeout))
        return NULL;
    long r;
    Py_BEGIN_ALLOW_THREADS
    r = syscall(SHARED_CALL, SHARED_WAIT, handle, offset, expected, timeout);
    Py_END_ALLOW_THREADS
    if (r == 0)
        return PyLong_FromLong(0);
    if (errno == EAGAIN)
        return PyLong_FromLong(1);
    if (errno == ETIMEDOUT)
        return PyLong_FromLong(2);
    /* A signal: its handler runs now; woken, as a futex may be. */
    if (errno == EINTR)
        return PyErr_CheckSignals() < 0 ? NULL : PyLong_FromLong(0);
    return PyErr_SetFromErrno(PyExc_OSError);
}

static PyObject *
ossys_shared_wake(PyObject *self, PyObject *args)
{
    int handle, count = -1;
    unsigned int offset;
    if (!PyArg_ParseTuple(args, "iI|i", &handle, &offset, &count))
        return NULL;
    return shared_result(syscall(SHARED_CALL, SHARED_WAKE, handle, offset, count));
}

/* WebSockets as descriptors (packages/c/include/ossys/websocket.h): a WebSocket
   handle made a file descriptor, by OSSys's system call 1105, so that select, poll, epoll and asyncio's event loop
   see it. The typed API is ossys.net.websocket, which keeps making its calls on the handle (the descriptor's). */
#define WEBSOCKET_CALL 1105
enum { WEBSOCKET_OPEN, WEBSOCKET_ADOPT };

static PyObject *
ossys_websocket_fd(PyObject *self, PyObject *args)
{
    int handle, flags = 0;
    if (!PyArg_ParseTuple(args, "i|i", &handle, &flags))
        return NULL;
    return shared_result(syscall(WEBSOCKET_CALL, WEBSOCKET_ADOPT, handle, flags));
}

static PyMethodDef ossys_methods[] = {
    {"call", ossys_call, METH_VARARGS, call_doc},
    {"timed", ossys_timed, METH_VARARGS, timed_doc},
    {"fd_handle", ossys_fd_handle, METH_VARARGS, fd_handle_doc},
    {"surface_create", ossys_surface_create, METH_VARARGS, surface_create_doc},
    {"surface_present", ossys_surface_present, METH_VARARGS, surface_present_doc},
    {"surface_wait", ossys_surface_wait, METH_VARARGS, surface_wait_doc},
    {"surface_state", ossys_surface_state, METH_VARARGS, "surface_state(token) -> 1 attached | 2 shown"},
    {"surface_frames", ossys_surface_frames, METH_VARARGS, "surface_frames(token) -> frames the screen has taken"},
    {"surface_free", ossys_surface_free, METH_VARARGS, "surface_free(token): forgets the surface here"},
    {"shared_create", ossys_shared_create, METH_VARARGS, "shared_create(size) -> handle: a new shared region, all zero"},
    {"shared_open", ossys_shared_open, METH_VARARGS, "shared_open(token) -> handle: the region with that token"},
    {"shared_close", ossys_shared_close, METH_VARARGS, "shared_close(handle)"},
    {"shared_size", ossys_shared_size, METH_VARARGS, "shared_size(handle) -> the region's size in bytes"},
    {"shared_token", ossys_shared_token, METH_VARARGS, "shared_token(handle) -> the region's token (32 hex digits)"},
    {"shared_read", ossys_shared_read, METH_VARARGS, "shared_read(handle, offset, length) -> bytes"},
    {"shared_write", ossys_shared_write, METH_VARARGS, "shared_write(handle, offset, data)"},
    {"shared_load", ossys_shared_load, METH_VARARGS, "shared_load(handle, offset) -> the 32-bit word (atomic)"},
    {"shared_store", ossys_shared_store, METH_VARARGS, "shared_store(handle, offset, value) (atomic)"},
    {"shared_add", ossys_shared_add, METH_VARARGS, "shared_add(handle, offset, value) -> the word before (atomic)"},
    {"shared_cas", ossys_shared_cas, METH_VARARGS, "shared_cas(handle, offset, expected, value) -> the word before (atomic)"},
    {"shared_wait", ossys_shared_wait, METH_VARARGS, shared_wait_doc},
    {"websocket_fd", ossys_websocket_fd, METH_VARARGS, "websocket_fd(handle, flags=0) -> a file descriptor that is the WebSocket handle from now on"},
    {"shared_wake", ossys_shared_wake, METH_VARARGS, "shared_wake(handle, offset, count=-1) -> how many were woken"},
    {NULL, NULL, 0, NULL},
};

static struct PyModuleDef ossys_module = {
    PyModuleDef_HEAD_INIT, "_ossys", "Raw OSSys interface calls.", -1, ossys_methods,
};

PyMODINIT_FUNC
PyInit__ossys(void)
{
    return PyModule_Create(&ossys_module);
}
