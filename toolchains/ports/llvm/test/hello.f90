! The flang test of toolchains/ports/llvm: a main program, a module with a contained function, an
! array, complex and double precision arithmetic, and list-directed and formatted output.
module shapes
  implicit none
contains
  pure function area(r) result(a)
    real(8), intent(in) :: r
    real(8) :: a
    a = 4 * atan(1.0d0) * r * r
  end function
end module

program hello
  use shapes
  implicit none
  integer :: i, s
  integer :: v(5) = [1, 2, 3, 4, 5]
  complex :: z
  s = 0
  do i = 1, 10
    s = s + i
  end do
  z = cmplx(1.0, 2.0) * cmplx(3.0, -1.0)
  print *, 'hello from Fortran inside OSSys'
  print '(a, i0, a, i0)', 'sum 1..10 = ', s, ', sum(v*v) = ', sum(v * v)
  print '(a, f8.5)', 'area of the unit circle = ', area(1.0d0)
  print '(a, f4.1, a, f4.1, a)', 'z = (', real(z), ', ', aimag(z), ')'
end program
