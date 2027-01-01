/* mpitest: the parts of MPI a test wants, over any number of ranks.
   mpitest         a ring of Isend and Irecv (short and long messages), Allreduce, and a Cartesian grid
   mpitest abort   the last rank calls MPI_Abort(7) while the others wait for a message that never comes
   mpitest die     the last rank ends by a signal instead */
#include <mpi.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define LONG 200000
int main(int argc, char **argv) {
  int me, n, sum, dims[2] = {0, 0}, periods[2] = {0, 1}, at[2], left, right, ok = 1, all;
  MPI_Init(&argc, &argv);
  MPI_Comm_rank(MPI_COMM_WORLD, &me);
  MPI_Comm_size(MPI_COMM_WORLD, &n);
  if (argc > 1) {
    if (me == n - 1) { if (!strcmp(argv[1], "abort")) MPI_Abort(MPI_COMM_WORLD, 7); else raise(SIGKILL); }
    MPI_Recv(&sum, 1, MPI_INT, n - 1, 9, MPI_COMM_WORLD, MPI_STATUS_IGNORE);
  }
  int *out = malloc(LONG * sizeof *out), *in = malloc(LONG * sizeof *in);
  for (int count = 1; count <= LONG; count *= LONG) {
    MPI_Request r[2];
    for (int i = 0; i < count; i++) out[i] = me * LONG + i;
    MPI_Irecv(in, count, MPI_INT, (me + n - 1) % n, count, MPI_COMM_WORLD, &r[0]);
    MPI_Isend(out, count, MPI_INT, (me + 1) % n, count, MPI_COMM_WORLD, &r[1]);
    MPI_Waitall(2, r, MPI_STATUSES_IGNORE);
    for (int i = 0; i < count; i++) ok &= in[i] == (me + n - 1) % n * LONG + i;
  }
  MPI_Allreduce(&me, &sum, 1, MPI_INT, MPI_SUM, MPI_COMM_WORLD);
  MPI_Allreduce(&ok, &all, 1, MPI_INT, MPI_MIN, MPI_COMM_WORLD);
  MPI_Comm grid;
  MPI_Dims_create(n, 2, dims);
  MPI_Cart_create(MPI_COMM_WORLD, 2, dims, periods, 1, &grid);
  MPI_Comm_rank(grid, &me);
  MPI_Cart_coords(grid, me, 2, at);
  MPI_Cart_shift(grid, 1, 1, &left, &right);
  for (int i = 0; i < n; i++) {
    MPI_Barrier(grid);
    if (i == me && me == n - 1) { printf("ranks %d messages %s sum %d grid %dx%d last at %d,%d between %d and %d\n", n, all ? "right" : "wrong", sum, dims[0], dims[1], at[0], at[1], left, right); fflush(stdout); }
  }
  MPI_Finalize();
  return 0;
}
