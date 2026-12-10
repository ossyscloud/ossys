! OpenMP in Fortran: a parallel loop with a reduction, and the threads of a parallel region counted, through
! omp_lib. Built by flang -fopenmp inside OSSys.
program omp
  use omp_lib
  implicit none
  integer :: i, team, counted
  double precision :: s
  s = 0
  !$omp parallel do reduction(+:s)
  do i = 1, 100000
    s = s + dble(i)
  end do
  !$omp end parallel do
  team = 0
  counted = 0
  !$omp parallel shared(team, counted)
  !$omp critical
  counted = counted + 1
  team = max(team, omp_get_num_threads())
  !$omp end critical
  !$omp end parallel
  print '(a, f14.1, a, i0, a, i0, a, i0)', 'sum ', s, ', team ', team, ', counted ', counted, ', max ', omp_get_max_threads()
  if (s /= 5000050000d0 .or. counted /= team .or. team < 2) stop 1
end program omp
