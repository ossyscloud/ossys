# Xossys's link, made with the variables of Xephyr's Makefile (configure writes it even when Xephyr is not
# built): the same kdrive libraries and flags, from hw/kdrive/ossys beside it. build.sh runs
#   make -C hw/kdrive/ossys -f ../ephyr/Makefile -f <this file> Xossys
# OSSYS_C is packages/c (the C runtime for OSSys's interfaces), given by build.sh.
XOSSYS_OBJS = xossys.o host.o shm.o ossys.o

xossys.o: xossys.c host.h
	$(COMPILE) -c -o $@ xossys.c

# MIT-SHM (ADR 0137): X's headers and OSSys's shared regions.
shm.o: shm.c
	$(COMPILE) -I$(OSSYS_C)/include -c -o $@ shm.c

host.o: host.c host.h
	$(CC) $(CFLAGS) -Wall -I$(OSSYS_C)/include -c -o $@ host.c

ossys.o: $(OSSYS_C)/ossys.c
	$(CC) $(CFLAGS) -I$(OSSYS_C)/include -c -o $@ $(OSSYS_C)/ossys.c

# poll() is wrapped (host.c): the main loop's wait takes in the desktop's input; system() too, so that
# nothing can fork (host.c says why).
Xossys: $(XOSSYS_OBJS) $(KDRIVE_LOCAL_LIBS)
	$(LINK) $(XOSSYS_OBJS) $(KDRIVE_LIBS) -Wl,--wrap=poll -Wl,--wrap=system
