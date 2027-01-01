! mpif08test: MPI from Fortran the new way, mpi_f08: strings, a section of an array as a buffer, and a file all ranks write.
program mpif08test
  use mpi_f08
  implicit none
  integer :: me, n, got(4), table(2, 4), i, found, length
  character(12) :: word
  character(MPI_MAX_INFO_VAL) :: value
  logical :: there
  type(MPI_Info) :: info
  type(MPI_File) :: file
  type(MPI_Request) :: r(2)
  call MPI_Init()
  call MPI_Comm_rank(MPI_COMM_WORLD, me)
  call MPI_Comm_size(MPI_COMM_WORLD, n)
  word = merge('a string    ', 'nothing     ', me == 0)
  call MPI_Bcast(word, 12, MPI_CHARACTER, 0, MPI_COMM_WORLD)
  call MPI_Info_create(info)
  call MPI_Info_set(info, 'key', 'kept')
  call MPI_Info_get(info, 'key', len(value), value, there)
  call MPI_Info_free(info)
  table = me
  call MPI_Irecv(got, 4, MPI_INTEGER, mod(me + n - 1, n), 1, MPI_COMM_WORLD, r(1))
  call MPI_Isend(table(1, :), 4, MPI_INTEGER, mod(me + 1, n), 1, MPI_COMM_WORLD, r(2))
  call MPI_Waitall(2, r, MPI_STATUSES_IGNORE)
  call MPI_File_open(MPI_COMM_WORLD, 'mpif08test.out', ior(MPI_MODE_CREATE, MPI_MODE_RDWR), MPI_INFO_NULL, file)
  call MPI_File_write_at_all(file, int(me * 4, MPI_OFFSET_KIND), me + 10, 1, MPI_INTEGER, MPI_STATUS_IGNORE)
  call MPI_Barrier(MPI_COMM_WORLD)
  call MPI_File_read_at(file, int(mod(me + 1, n) * 4, MPI_OFFSET_KIND), i, 1, MPI_INTEGER, MPI_STATUS_IGNORE)
  call MPI_File_close(file)
  call MPI_Reduce(i, found, 1, MPI_INTEGER, MPI_SUM, 0, MPI_COMM_WORLD)
  if (me == 0) print '(4a,i3,a,i4)', trim(word), ' ', trim(value), ' got', sum(got), ' file', found
  call MPI_Finalize()
end program
