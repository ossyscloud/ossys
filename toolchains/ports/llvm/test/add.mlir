// The MLIR test of toolchains/ports/llvm: a function in the func and arith dialects, lowered by
// mlir-opt to the LLVM dialect, translated by mlir-translate to LLVM IR, compiled by clang and
// called from C (add-main.c).
func.func @mlir_add(%a: i32, %b: i32) -> i32 {
  %c = arith.addi %a, %b : i32
  %d = arith.muli %c, %c : i32
  return %d : i32
}
