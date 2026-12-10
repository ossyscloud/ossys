# Two files, a pattern rule, run with -j2.
CC = clang
CFLAGS = -O2
OBJS = main.o add.o

hello: $(OBJS)
	$(CC) $(OBJS) -o $@

%.o: %.c add.h
	$(CC) $(CFLAGS) -c $< -o $@

clean:
	rm -f hello $(OBJS)
