// build: -pthread -fexceptions -ossys-sjlj
// sjlj.cpp in a program with threads, its tests run in a thread of their own.
#define THREADS 1
#include "sjlj.cpp"
