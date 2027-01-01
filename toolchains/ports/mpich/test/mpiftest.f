! mpiftest: MPI from Fortran the old way, mpif.h. A COMMON block, and a string for a buffer: WebAssembly has the first
! only by OSSys's change to flang, and the second by its change to mpif.h.
      program mpiftest
      include 'mpif.h'
      integer ierr, me, n, mine, every, table(2,3)
      integer st(MPI_STATUS_SIZE)
      character*12 word
      common /kept/ mine, every
      call MPI_INIT(ierr)
      call MPI_COMM_RANK(MPI_COMM_WORLD, me, ierr)
      call MPI_COMM_SIZE(MPI_COMM_WORLD, n, ierr)
      mine = me + 1
      call summed()
      call MPI_SENDRECV(me, 1, MPI_INTEGER, mod(me+1, n), 5, mine, 1,
     &  MPI_INTEGER, mod(me+n-1, n), 5, MPI_COMM_WORLD, st, ierr)
      word = 'nothing'
      table = 0
      if (me .eq. n-1) word = 'a string'
      if (me .eq. n-1) table(2,:) = 7
      call MPI_BCAST(word, 12, MPI_CHARACTER, n-1, MPI_COMM_WORLD, ierr)
      call MPI_BCAST(table(2,:), 3, MPI_INTEGER, n-1, MPI_COMM_WORLD,
     &  ierr)
      if (me .eq. 0) print '(a,i3,a,i3,a,i3,a,i3,1x,a)', 'sum', every,
     &  ' from', mine, ' source', st(MPI_SOURCE), ' table', sum(table),
     &  word
      call MPI_FINALIZE(ierr)
      end
      subroutine summed()
      include 'mpif.h'
      integer mine, every, ierr
      common /kept/ mine, every
      call MPI_ALLREDUCE(mine, every, 1, MPI_INTEGER, MPI_SUM,
     &  MPI_COMM_WORLD, ierr)
      end
