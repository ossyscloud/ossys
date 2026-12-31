! flang -foffload=webgpu: 64-bit arithmetic on the graphics card, at its edges and in between. Run with OSSYS_OFFLOAD=compare,
! which does the loops on the card and on the processor and says where they differ, by a bit even (tests/e2e/llvm.spec.ts). With -cpp -DFUNCTIONS it tries sin, cos, log and powers too:
! for a real card, as one imitated in software takes minutes to make that shader ready.
program edges
  implicit none
  integer, parameter :: n = 48, ops = 22
  integer(8), parameter :: bits(20) = [integer(8) :: 0, 1, 2, 4503599627370495_8, 4503599627370496_8, 4503599627370497_8, 4607182418800017408_8, 4607182418800017409_8, 4607182418800017407_8, &
    9218868437227405311_8, 9218868437227405312_8, 9221120237041090560_8, 4841369599423283200_8, 4841369599423283199_8, 4746794007244308480_8, 4746794007248502784_8, 4609753056924675352_8, 5057542381537067008_8, 3936146074321813504_8, 4649454530587146735_8]
  real(8) :: x(n), r(ops, n, n), t, total
  integer :: i, j, k, seed
  x(1:20) = transfer(bits, x(1:20))
  x(21:40) = -x(1:20)
  seed = 12345
  do i = 41, n
    seed = mod(seed * 1103 + 12345, 65536)
    x(i) = (seed - 32768) * 1.37d-3
  end do
  r = 0
  total = 0
  !$omp target teams distribute parallel do collapse(2) private(t) reduction(max:total) map(to:x) map(tofrom:r)
  !$acc parallel loop collapse(2) private(t) reduction(max:total) copyin(x) copy(r)
  do j = 1, n
    do i = 1, n
      r(1,i,j) = x(i) + x(j)
      r(2,i,j) = x(i) - x(j)
      r(3,i,j) = x(i) * x(j)
      r(4,i,j) = x(i) / x(j)
      r(5,i,j) = sqrt(x(i))
      r(6,i,j) = max(x(i), x(j))
      r(7,i,j) = merge(1.0d0, 0.0d0, x(i) < x(j))
      r(8,i,j) = merge(1.0d0, 0.0d0, x(i) == x(j))
      r(9,i,j) = real(real(x(i), 4), 8)
      r(10,i,j) = int(x(i))
      r(11,i,j) = aint(x(i))
      r(12,i,j) = sign(x(i), x(j))
      r(13,i,j) = exp(x(i))
#ifdef FUNCTIONS
      r(14,i,j) = log(x(i))
      r(15,i,j) = sin(x(i))
      r(16,i,j) = cos(x(i))
      r(17,i,j) = x(i) ** x(j)
#endif
      r(18,i,j) = x(i) ** 3
      r(19,i,j) = x(i) ** (j - 24)
      r(21,i,j) = x(i) ** 5
      r(22,i,j) = x(i) ** (-7)
      t = 0
      do k = 1, j
        t = t + x(i) * k
      end do
      r(20,i,j) = t
      if (abs(x(i)) < 100 .and. abs(x(j)) < 100) total = max(total, r(3,i,j))
    end do
  end do
  k = 0
  do j = 1, n
    k = ieor(ishftc(k, 7), int(ibits(transfer(r(4,j,41), 1_8), 0, 31)))
  end do
  print *, 'done', k, total
end program
