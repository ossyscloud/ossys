! A harder flang test: assumed-shape and allocatable arrays (descriptors), MATMUL and other
! runtime intrinsics, a complex-valued function (the wasm32 ABI: complex results through a
! hidden pointer), REAL(16) (long double, soft float), ISO_C_BINDING, an internal WRITE,
! derived types with a type-bound procedure, and a solve by Gaussian elimination.
module linalg
  use iso_c_binding, only: c_int, c_double, c_sizeof
  implicit none
  type :: counter
    integer :: n = 0
  contains
    procedure :: bump
  end type
contains
  subroutine bump(self, by)
    class(counter), intent(inout) :: self
    integer, intent(in) :: by
    self%n = self%n + by
  end subroutine

  subroutine solve(a, b, x)
    real(8), intent(inout) :: a(:, :), b(:)
    real(8), intent(out) :: x(:)
    integer :: i, k, n
    real(8) :: f
    n = size(b)
    do k = 1, n - 1
      do i = k + 1, n
        f = a(i, k) / a(k, k)
        a(i, k:n) = a(i, k:n) - f * a(k, k:n)
        b(i) = b(i) - f * b(k)
      end do
    end do
    do i = n, 1, -1
      x(i) = (b(i) - dot_product(a(i, i+1:n), x(i+1:n))) / a(i, i)
    end do
  end subroutine

  complex(8) function rotate(z, turns)
    complex(8), intent(in) :: z
    integer, intent(in) :: turns
    rotate = z * (0.0d0, 1.0d0) ** turns
  end function
end module

program more
  use linalg
  implicit none
  real(8), allocatable :: a(:, :), b(:), x(:), m(:, :)
  real(16) :: q
  complex(8) :: z
  type(counter) :: c
  character(len=40) :: line
  integer :: i
  integer(c_int) :: ci
  allocate(a(3, 3), b(3), x(3))
  a = reshape([4d0, 2d0, 1d0, 2d0, 5d0, 3d0, 1d0, 3d0, 6d0], [3, 3])
  b = [7d0, 10d0, 10d0]
  m = matmul(a, reshape([1d0, 0d0, 0d0, 0d0, 1d0, 0d0, 0d0, 0d0, 1d0], [3, 3]))
  call solve(a, b, x)
  print '(a, 3f8.4)', 'x =', x
  print '(a, f6.1, a, i0)', 'sum(m) =', sum(m), ', maxloc(m(:,1)) = ', maxloc(m(:, 1), 1)
  q = 1.0_16 / 3.0_16
  print '(a, i0, a, l1)', 'real(16) digits ', digits(q), ', 1/3*3 == 1: ', abs(q * 3 - 1) < 1e-30_16
  z = rotate((1d0, 2d0), 1)
  print '(a, 2f6.1)', 'rotate((1,2), 1) =', real(z), aimag(z)
  do i = 1, 4
    call c%bump(i)
  end do
  write (line, '(a, i0)') 'counter ', c%n
  print '(a)', trim(line)
  ci = 7
  print '(a, i0, a, i0)', 'c_int ', ci, ', c_sizeof(c_double) ', c_sizeof(1.0_c_double)
end program
