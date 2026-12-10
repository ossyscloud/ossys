/* A tiny Python extension module, built by dl.test.ts with
   `ossys-cc -dynamic -pthread -fPIC -shared` against the Python port's headers and imported by
   Python as spam.cpython-314.so. */
#define PY_SSIZE_T_CLEAN
#include <Python.h>

static long calls;

static PyObject *spam_add(PyObject *self, PyObject *args) {
    long a, b;
    (void)self;
    if (!PyArg_ParseTuple(args, "ll", &a, &b)) return NULL;
    calls++;
    return PyLong_FromLong(a + b);
}

/* Calls back into Python, which may fork or raise. */
static PyObject *spam_call(PyObject *self, PyObject *f) {
    (void)self;
    calls++;
    return PyObject_CallFunction(f, "i", 21);
}

static PyObject *spam_calls(PyObject *self, PyObject *unused) {
    (void)self; (void)unused;
    return PyLong_FromLong(calls);
}

static PyMethodDef methods[] = {
    {"add", spam_add, METH_VARARGS, "Adds two integers."},
    {"call", spam_call, METH_O, "Calls f(21)."},
    {"calls", spam_calls, METH_NOARGS, "How many calls this module has had."},
    {NULL, NULL, 0, NULL},
};

static struct PyModuleDef module = { PyModuleDef_HEAD_INIT, "spam", "A tiny extension module.", -1, methods, NULL, NULL, NULL, NULL };

PyMODINIT_FUNC PyInit_spam(void) {
    PyObject *m = PyModule_Create(&module);
    if (m) PyModule_AddIntConstant(m, "answer", 42);
    return m;
}
