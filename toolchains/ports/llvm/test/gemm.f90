! Reference BLAS DGEMM (fetched by the test from Reference-LAPACK 3.12.1, not kept here), compiled
! inside OSSys with dgemm.f, lsame.f and xerbla.f: C = A*B for n = 200, checked against MATMUL
! and timed with SYSTEM_CLOCK.
program gemm
  implicit none
  integer, parameter :: n = 200
  real(8), allocatable :: a(:, :), b(:, :), c(:, :), d(:, :)
  integer(8) :: t0, t1, rate
  integer :: i, j
  external :: dgemm
  allocate(a(n, n), b(n, n), c(n, n), d(n, n))
  do j = 1, n
    do i = 1, n
      a(i, j) = mod(i + 2 * j, 7) - 3
      b(i, j) = mod(3 * i + j, 5) - 2
    end do
  end do
  c = 0
  call system_clock(t0, rate)
  call dgemm('N', 'N', n, n, n, 1.0d0, a, n, b, n, 0.0d0, c, n)
  call system_clock(t1)
  d = matmul(a, b)
  print '(a, i0, a, l1)', 'dgemm n=', n, ' matches matmul: ', maxval(abs(c - d)) == 0
  print '(a, f8.1, a)', 'dgemm took ', 1000.0d0 * (t1 - t0) / rate, ' ms'
  print '(a, f8.1)', 'Mflop/s ', 2.0d0 * n**3 / (dble(t1 - t0) / rate) / 1d6
end program
