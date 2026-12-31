! What cannot go to the graphics card is refused, by name and line (tests/e2e/llvm.spec.ts).
subroutine refused(n, k, h, a, s)
  integer :: n, i, k(n)
  real(8) :: h(n), a(n), s
  !$omp target teams distribute parallel do map(tofrom:h) map(to:k)
  do i = 1, n
    !$omp atomic
    h(k(i)) = h(k(i)) + 1
  end do
  !$omp target teams distribute parallel do map(tofrom:a)
  do i = 1, n
    s = a(i)
    a(i) = 2 * s
  end do
  !$omp target teams distribute parallel do map(tofrom:a)
  do i = 1, n
    call other(a(i))
  end do
end subroutine
