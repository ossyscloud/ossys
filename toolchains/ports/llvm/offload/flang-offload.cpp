// flang-offload: Fortran's marked loops (OpenMP target, OpenACC) on the graphics card by WebGPU. ADR 0195; docs/ref/ports.md.
//
// flang started with -foffload=webgpu hands its front end's command line to this program (patches/flang-offload.patch), which
//   1. has flang turn the source into FIR, its own intermediate form;
//   2. turns each marked region into plain loops, which are the processor's version (struct Marked, "directives");
//   3. writes those same loops as WGSL (struct Shader), and puts both into the program, chosen as it runs by the library
//      libossys_offload.a (ossys_offload.c);
//   4. has flang compile what came of it.
// What it does not know it refuses, with file, line and reason, and then no object is made. BSD-3-Clause, as OSSys.
#include "flang/Optimizer/Dialect/FIRDialect.h"
#include "flang/Optimizer/Dialect/FIROps.h"
#include "flang/Optimizer/OpenACC/Support/RegisterOpenACCExtensions.h"
#include "mlir/Dialect/Arith/IR/Arith.h"
#include "mlir/Dialect/ControlFlow/IR/ControlFlowOps.h"
#include "mlir/Dialect/DLTI/DLTI.h"
#include "mlir/Dialect/Func/IR/FuncOps.h"
#include "mlir/Dialect/LLVMIR/LLVMDialect.h"
#include "mlir/Dialect/Math/IR/Math.h"
#include "mlir/Dialect/OpenACC/OpenACC.h"
#include "mlir/Dialect/OpenMP/OpenMPDialect.h"
#include "mlir/IR/Matchers.h"
#include "mlir/IR/Verifier.h"
#include "mlir/Interfaces/SideEffectInterfaces.h"
#include "mlir/Parser/Parser.h"
#include "llvm/Support/SourceMgr.h"
#include "llvm/Support/raw_ostream.h"
#include <cmath>
#include <cstdlib>
#include <fstream>
#include <functional>
#include <map>
#include <set>
#include <sstream>
#include <spawn.h>
#include <sys/wait.h>
#include <unistd.h>
using namespace mlir;
using std::string;
using Strings = std::vector<string>;

static string S(int64_t n) { return std::to_string(n); }
static string where(Location l) {
  string r;
  l->walk([&](Location x) {
    if (auto f = dyn_cast<FileLineColLoc>(x)) { r = f.getFilename().str() + ":" + S(f.getLine()); return WalkResult::interrupt(); }
    return WalkResult::advance();
  });
  char here[4096];
  if (getcwd(here, sizeof here)) if (string h = string(here) + "/"; r.compare(0, h.size(), h) == 0) r = r.substr(h.size());
  return r.empty() ? "?" : r;
}
struct Refused { string why; Location loc; };
[[noreturn]] static void refuse(Operation *o, const string &why) { throw Refused{why, o->getLoc()}; }
static string opName(Operation *o) { return o->getName().getStringRef().str(); }
/** The name a Fortran programmer gave: _QMmFsubEx is x. */
static string plain(StringRef s) { auto e = s.rfind('E'); return s.starts_with("_Q") && e != StringRef::npos ? s.substr(e + 1).str() : s.str(); }

enum Flags { TO = 1, FROM = 2, PRESENT = 4, DELETE = 8 }; // (as ossys_offload.c has them, with 16 for an array only read and 32 for one of real numbers)
enum DataKind { ENTER_REGION, ENTER, EXIT, UPDATE };

// ---- what a value of the program goes back to

/** Where an address or a descriptor comes from: the variable itself, through every way FIR has of naming it again. */
static Value root(Value v) {
  while (Operation *d = v.getDefiningOp()) {
    if (auto x = dyn_cast<fir::DeclareOp>(d)) v = x.getMemref();
    else if (auto x = dyn_cast<fir::BoxAddrOp>(d)) v = x.getVal();
    else if (auto x = dyn_cast<fir::EmboxOp>(d)) { if (x.getSlice()) break; v = x.getMemref(); }
    else if (auto x = dyn_cast<fir::ReboxOp>(d)) { if (x.getSlice()) break; v = x.getBox(); }
    else if (auto x = dyn_cast<fir::ConvertOp>(d); x && !fir::isa_trivial(x.getType()) && !fir::isa_trivial(x.getValue().getType())) v = x.getValue();
    else if (auto x = dyn_cast<fir::LoadOp>(d); x && (fir::isa_box_type(x.getType()) || x.getMemref().getDefiningOp<fir::BoxOffsetOp>())) v = x.getMemref();
    else if (auto x = dyn_cast<fir::BoxOffsetOp>(d)) v = x.getBoxRef();
    else break;
  }
  return v;
}
/** The same variable, though a module's is looked up afresh at each use. */
static bool same(Value a, Value b) {
  a = root(a); b = root(b);
  if (a == b) return true;
  auto x = a.getDefiningOp<fir::AddrOfOp>(), y = b.getDefiningOp<fir::AddrOfOp>();
  return x && y && x.getSymbol() == y.getSymbol();
}
static string nameOf(Value v) {
  while (Operation *d = v.getDefiningOp()) {
    if (auto x = dyn_cast<fir::DeclareOp>(d)) return plain(x.getUniqName());
    if (auto x = dyn_cast<fir::AddrOfOp>(d)) return plain(x.getSymbol().getLeafReference().getValue());
    if (auto x = dyn_cast<fir::AllocaOp>(d)) return x.getBindcName() ? x.getBindcName()->str() : "a variable";
    if (d->getNumOperands() == 0) break;
    v = d->getOperand(0);
  }
  return "a variable";
}
static bool isScalar(Type t) { return fir::isa_trivial(t); }
/** The array a type is of, through references and descriptors, or none. */
static fir::SequenceType arrayOf(Type t) {
  while (Type u = fir::dyn_cast_ptrOrBoxEleTy(t)) t = u;
  return dyn_cast<fir::SequenceType>(t);
}
static Type elementOf(Type t) { auto s = arrayOf(t); return s ? s.getEleTy() : Type(); }
static int bytes(Type t, Operation *o) {
  if (auto l = dyn_cast<fir::LogicalType>(t)) return l.getFKind();
  if (t.isIntOrFloat()) return t.getIntOrFloatBitWidth() / 8;
  if (t.isIndex()) return 4;
  if (isa<ComplexType>(t)) refuse(o, "complex numbers");
  if (isa<fir::RecordType>(t)) refuse(o, "a derived type");
  if (isa<fir::CharacterType>(t)) refuse(o, "characters");
  refuse(o, "a type it does not know");
}
/** f 32-bit real, d 64-bit real, i 32-bit integer, b truth, l a 64-bit integer (only one known to fit 32 bits is let through). */
static char kindOf(Type t, Operation *o) {
  if (t.isF32()) return 'f';
  if (t.isF64()) return 'd';
  if (t.isInteger(1)) return 'b';
  if (t.isInteger(32) || t.isIndex()) return 'i';
  if (t.isInteger(64)) return 'l';
  if (auto l = dyn_cast<fir::LogicalType>(t); l && l.getFKind() == 4) return 'i';
  if (isa<fir::LogicalType>(t) || t.isInteger(8) || t.isInteger(16) || t.isF16()) refuse(o, "numbers of 8 or 16 bits, or a logical that is not of 32");
  bytes(t, o);
  refuse(o, "a type it does not know");
}

struct Array { Value var; int flags; string name; SmallVector<std::array<Value, 2>> section; bool clause, written = false, atomic = false; };
struct Reduction { Value var; string op; };

// ---- a region, from directives to loops

struct Marked {
  Operation *op;          // the directive, while it is there
  Location loc;
  string at, name;
  Value cond;             // the if clause
  int implicit = TO | FROM; // how an array without a clause goes
  std::vector<Array> arrays;
  std::vector<Reduction> reductions;
  std::vector<fir::DoLoopOp> nest; // the loops given to the card, the outermost first
  std::vector<Value> locals; // each iteration's own variables
  Block *allocas;

  Marked(Operation *o) : op(o), loc(o->getLoc()), at(where(o->getLoc())) {
    Operation *f = o->getParentOp();
    while (!isa<func::FuncOp>(f) && !isa<omp::ParallelOp>(f)) f = f->getParentOp();
    allocas = &f->getRegion(0).front();
    auto fn = isa<func::FuncOp>(f) ? cast<func::FuncOp>(f) : f->getParentOfType<func::FuncOp>();
    StringRef n = fn.getName();
    name = n.contains('P') ? n.substr(n.rfind('P') + 1).str() : n == "_QQmain" ? "the main program" : n.str();
  }
  Value local(Type t, Operation *o) {
    if (auto s = dyn_cast<fir::SequenceType>(t); s && s.hasDynamicExtents()) refuse(o, "a private array whose size is not a constant");
    OpBuilder b = OpBuilder::atBlockBegin(allocas);
    Value v = fir::AllocaOp::create(b, o->getLoc(), t);
    locals.push_back(v);
    return v;
  }
  /** A variable of the iteration's own in place of `with`, begun as `from` has it if it is firstprivate. */
  void own(Value with, Value from, bool first, Operation *o) {
    Type t = fir::unwrapRefType(with.getType());
    OpBuilder b(o);
    if (isScalar(t)) {
      Value v = local(t, o);
      if (first && !inNest) firsts.push_back({v, from});
      else if (first) fir::StoreOp::create(b, o->getLoc(), fir::LoadOp::create(b, o->getLoc(), from), v);
      with.replaceAllUsesWith(v);
      return;
    }
    if (first) refuse(o, "a firstprivate array");
    if (isa<fir::SequenceType>(t)) { with.replaceAllUsesWith(local(t, o)); return; }
    // (OpenMP gives a private array as a place holding its descriptor. The loads of it are the array's own address with its shape.)
    auto box = dyn_cast<fir::BoxType>(t);
    auto s = box ? dyn_cast<fir::SequenceType>(box.getEleTy()) : fir::SequenceType();
    if (!s || s.hasDynamicExtents()) refuse(o, "a private array whose size is not a constant");
    Value v = local(s, o);
    OpBuilder e = OpBuilder::atBlockBegin(allocas);
    e.setInsertionPointAfterValue(v);
    SmallVector<Value> ext;
    for (auto n : s.getShape()) ext.push_back(arith::ConstantIndexOp::create(e, o->getLoc(), n));
    Value shape = fir::ShapeOp::create(e, o->getLoc(), ext), boxed = fir::EmboxOp::create(e, o->getLoc(), t, v, shape), place = fir::AllocaOp::create(e, o->getLoc(), t);
    fir::StoreOp::create(e, o->getLoc(), boxed, place);
    for (Operation *u : llvm::make_early_inc_range(with.getUsers())) unboxed(u, with, boxed);
    with.replaceAllUsesWith(place);
  }
  void unboxed(Operation *u, Value from, Value boxed) {
    if (auto d = dyn_cast<fir::DeclareOp>(u)) { for (Operation *w : llvm::make_early_inc_range(d->getUsers())) unboxed(w, d.getResult(), boxed); return; }
    if (auto l = dyn_cast<fir::LoadOp>(u)) l.getResult().replaceAllUsesWith(boxed);
  }
  std::vector<std::pair<Value, Value>> firsts;

  static string reductionKind(StringRef s, Operation *o) {
    for (auto [prefix, op] : {std::pair{"add_", "add"}, {"multiply_", "mul"}, {"max_", "max"}, {"min_", "min"}, {"iand_", "and"}, {"ior_", "or"}, {"ieor_", "xor"}})
      if (s.starts_with(prefix)) return op;
    refuse(o, "this kind of reduction (" + s.str() + ")");
  }
  static string reductionKind(acc::ReductionOperator k, Operation *o) {
    using O = acc::ReductionOperator;
    switch (k) {
    case O::AccAdd: return "add";
    case O::AccMul: return "mul";
    case O::AccMax: case O::AccMaxnumf: case O::AccMaximumf: return "max";
    case O::AccMin: case O::AccMinnumf: case O::AccMinimumf: return "min";
    case O::AccIand: return "and";
    case O::AccIor: return "or";
    case O::AccXor: return "xor";
    default: refuse(o, "this kind of reduction");
    }
  }
  void reduce(Value var, const string &kind, Operation *o) {
    if (inNest) return; // (a loop run in order adds straight into the variable)
    if (!isScalar(fir::unwrapRefType(var.getType()))) refuse(o, "a reduction into an array");
    for (auto &r : reductions) if (same(r.var, var)) return;
    reductions.push_back({root(var), kind});
  }
  bool inNest = false;

  // Each directive gives way to its own region's operations.
  void inlined(Operation *o) {
    if (!o->getRegion(0).hasOneBlock()) refuse(o, "a loop left part-way (exit, return, go to or do while)");
    Block &b = o->getRegion(0).front();
    if (b.mightHaveTerminator()) b.getTerminator()->erase();
    for (auto a : b.getArguments()) if (!a.use_empty()) refuse(o, "a clause of " + opName(o));
    o->getBlock()->getOperations().splice(Block::iterator(o), b.getOperations());
    o->erase();
  }
  /** `iv` of `n` loops within one another, from `body`'s arguments; the operations of `body` in the innermost. */
  void loops(Operation *o, Block &body, OperandRange lb, OperandRange ub, OperandRange st, bool inclusive) {
    if (!o->getRegion(0).hasOneBlock()) refuse(o, "a loop left part-way (exit, return, go to or do while)");
    if (!inclusive) refuse(o, "a loop that stops before its last value");
    bool outer = !inNest;
    if (outer && !nest.empty()) refuse(o, "a second loop in the region: give each loop a directive of its own");
    OpBuilder b(o);
    auto l = o->getLoc();
    auto index = [&](Value v) -> Value { return v.getType().isIndex() ? v : fir::ConvertOp::create(b, l, b.getIndexType(), v).getResult(); };
    SmallVector<std::array<Value, 3>> bounds;
    for (size_t i = 0; i < lb.size(); i++) {
      if (lb[i].getType().isInteger(64)) refuse(o, "a loop counted by a 64-bit integer");
      bounds.push_back({index(lb[i]), index(ub[i]), index(st[i])});
    }
    for (size_t i = 0; i < lb.size(); i++) {
      auto d = fir::DoLoopOp::create(b, l, bounds[i][0], bounds[i][1], bounds[i][2]);
      if (outer) nest.push_back(d);
      b.setInsertionPointToStart(d.getBody());
      Value iv = d.getInductionVar();
      if (iv.getType() != body.getArgument(i).getType()) iv = fir::ConvertOp::create(b, l, body.getArgument(i).getType(), iv);
      body.getArgument(i).replaceAllUsesWith(iv);
      if (i + 1 == lb.size()) {
        if (body.mightHaveTerminator()) body.getTerminator()->erase();
        d.getBody()->getOperations().splice(b.getInsertionPoint(), body.getOperations());
        inNest = true;
        directives(*d.getBody());
        if (outer) inNest = false;
      }
    }
    o->erase();
  }
  template <class T> void clauses(T w) { // a wrapper of OpenMP's: its private variables and its reductions
    auto ia = cast<omp::BlockArgOpenMPOpInterface>(w.getOperation());
    size_t i = 0;
    auto syms = w.getPrivateSymsAttr();
    for (auto [a, v] : llvm::zip(ia.getPrivateBlockArgs(), ia.getPrivateVars())) {
      auto p = SymbolTable::lookupNearestSymbolFrom<omp::PrivateClauseOp>(op, cast<SymbolRefAttr>(syms[i++]));
      own(a, v, p && p.getDataSharingType() == omp::DataSharingClauseType::FirstPrivate, w);
    }
    if constexpr (!std::is_same_v<T, omp::DistributeOp> && !std::is_same_v<T, omp::TargetOp>) {
      i = 0;
      auto names = w.getReductionSymsAttr();
      if (w.getReductionModAttr() && *w.getReductionMod() != omp::ReductionModifier::defaultmod) refuse(w, "a reduction's modifier");
      for (auto [a, v] : llvm::zip(ia.getReductionBlockArgs(), ia.getReductionVars())) {
        reduce(v, reductionKind(cast<SymbolRefAttr>(names[i++]).getLeafReference().getValue(), w), w);
        a.replaceAllUsesWith(v);
      }
    }
  }
  void directives(Block &b) {
    for (Operation &o : llvm::make_early_inc_range(b)) directive(&o);
  }
  void directive(Operation *o) {
    if (auto w = dyn_cast<omp::TeamsOp>(o)) return clauses(w), wrapped(o);
    if (auto w = dyn_cast<omp::ParallelOp>(o)) return clauses(w), wrapped(o);
    if (auto w = dyn_cast<omp::DistributeOp>(o)) return clauses(w), wrapped(o);
    if (auto w = dyn_cast<omp::WsloopOp>(o)) {
      if (w.getOrdered() || w.getLinearVars().size()) refuse(o, "the clause ordered or linear");
      return clauses(w), wrapped(o);
    }
    if (auto w = dyn_cast<omp::SimdOp>(o)) {
      if (w.getLinearVars().size()) refuse(o, "the clause linear");
      return clauses(w), wrapped(o);
    }
    if (auto w = dyn_cast<omp::LoopNestOp>(o)) {
      if (w.getTileSizes()) refuse(o, "a tiled loop");
      return loops(o, w.getRegion().front(), w.getLoopLowerBounds(), w.getLoopUpperBounds(), w.getLoopSteps(), w.getLoopInclusive());
    }
    if (auto w = dyn_cast<acc::LoopOp>(o)) {
      if (!inNest) {
        if (!w.getSeqAttr() && !w.getIndependentAttr())
          refuse(o, "a loop marked auto, or of `kernels`, which leaves the compiler to find out whether its iterations are independent: write `parallel loop`, or `kernels loop independent`");
        if (w.getSeqAttr()) refuse(o, "a loop said to be run in order (seq) as the outermost one");
      }
      if (w.getTileOperands().size()) refuse(o, "the clause tile");
      if (w.getLowerbound().empty()) refuse(o, "a loop whose bounds cannot be told (exit, return, go to or do while in it)");
      auto inc = w.getInclusiveUpperbound();
      bool all = inc.has_value();
      if (inc) for (bool x : *inc) all &= x;
      return loops(o, w.getBody(), w.getLowerbound(), w.getUpperbound(), w.getStep(), all);
    }
    if (auto p = dyn_cast<acc::PrivateOp>(o)) { own(p.getResult(), p.getVar(), false, o); return o->erase(); }
    if (auto p = dyn_cast<acc::FirstprivateOp>(o)) { own(p.getResult(), p.getVar(), true, o); return o->erase(); }
    if (auto p = dyn_cast<acc::ReductionOp>(o)) {
      auto r = p.getRecipe() ? SymbolTable::lookupNearestSymbolFrom<acc::ReductionRecipeOp>(op, *p.getRecipe()) : acc::ReductionRecipeOp();
      if (!r) refuse(o, "this kind of reduction");
      reduce(p.getVar(), reductionKind(r.getReductionOperator(), o), o);
      p.getResult().replaceAllUsesWith(p.getVar());
      return o->erase();
    }
    if (isa<omp::TerminatorOp, omp::YieldOp, acc::YieldOp, acc::TerminatorOp>(o)) return;
    if (isa<omp::AtomicUpdateOp, acc::AtomicUpdateOp>(o)) return atomic(o);
    StringRef d = o->getDialect() ? o->getDialect()->getNamespace() : "";
    if (d == "omp" || d == "acc") refuse(o, "the directive or clause " + opName(o));
    for (auto &r : o->getRegions()) for (auto &b : r) directives(b);
  }
  void wrapped(Operation *o) {
    if (o->getRegion(0).hasOneBlock()) directives(o->getRegion(0).front());
    inlined(o);
  }
  /** On the processor, one thread's loop, an atomic update is an ordinary one; the shader's writer finds it by its mark. */
  void atomic(Operation *o) {
    Block &b = o->getRegion(0).front();
    Value x = o->getOperand(0);
    Type t = b.getArgument(0).getType();
    if (t.isF64() || t.isInteger(64)) refuse(o, "an atomic update of a 64-bit number, which WebGPU cannot do: use a reduction");
    if (!t.isF32() && !t.isInteger(32)) refuse(o, "an atomic update of this type");
    OpBuilder e(o);
    auto load = fir::LoadOp::create(e, o->getLoc(), x);
    b.getArgument(0).replaceAllUsesWith(load);
    Value to = b.getTerminator()->getOperand(0);
    auto store = fir::StoreOp::create(e, o->getLoc(), to, x);
    b.getTerminator()->erase();
    o->getBlock()->getOperations().splice(Block::iterator(store), b.getOperations());
    load->setAttr("ossys.atomic", e.getUnitAttr());
    store->setAttr("ossys.atomic", e.getUnitAttr());
    o->erase();
  }

  // ---- the data clauses
  static std::optional<Array> omp_(omp::MapInfoOp m) {
    using F = omp::ClauseMapFlags;
    auto f = m.getMapType();
    if (bitEnumContainsAny(f, F::attach | F::ref_ptr | F::ref_ptee) && m.getMembers().empty()) return {};
    string name = m.getName().value_or("").str();
    if (name.empty() && m.getVarPtrPtr()) return {}; // (a descriptor's array: read through the one that names it)
    omp::MapInfoOp data = m;
    if (m.getMembers().size()) {
      if (m.getMembers().size() != 1 || !elementOf(m.getVarPtr().getType())) refuse(m, "a derived type (" + name + ")");
      data = m.getMembers()[0].getDefiningOp<omp::MapInfoOp>();
      f = data.getMapType();
    }
    if (m.getMapperId()) refuse(m, "a declared mapper");
    if (!elementOf(m.getVarPtr().getType())) return {}; // (numbers are taken along by value)
    if (data == m && bitEnumContainsAny(f, F::always)) refuse(m, "the modifier always");
    Value var = m.getVarPtr();
    if (auto l = var.getDefiningOp<fir::LoadOp>(); l && l.getMemref().getDefiningOp<fir::BoxOffsetOp>()) var = root(var);
    Array a{var, 0, name, {}, !bitEnumContainsAny(f, F::implicit)};
    if (bitEnumContainsAny(f, F::to)) a.flags |= TO;
    if (bitEnumContainsAny(f, F::from)) a.flags |= FROM;
    if (bitEnumContainsAny(f, F::del)) a.flags |= DELETE;
    if (bitEnumContainsAny(f, F::present)) a.flags |= PRESENT;
    if (!a.clause && !a.flags) a.flags = TO | FROM;
    for (Value b : data.getBounds()) { auto x = b.getDefiningOp<omp::MapBoundsOp>(); a.section.push_back({x.getLowerBound(), x.getUpperBound()}); }
    return a;
  }
  static std::optional<Array> acc_(Operation *d) {
    Value var = acc::getVar(d);
    string name = acc::getVarName(d).value_or("").str();
    if (!elementOf(var.getType())) { if (isScalar(fir::unwrapRefType(var.getType()))) return {}; refuse(d, "a derived type (" + name + ")"); }
    using C = acc::DataClause;
    Array a{var, 0, name.substr(0, name.find('(')), {}, !acc::getImplicitFlag(d)};
    switch (acc::getDataClause(d).value()) {
    case C::acc_copyin: case C::acc_copyin_readonly: case C::acc_update_device: a.flags = TO; break;
    case C::acc_copyout: case C::acc_update_self: case C::acc_update_host: a.flags = FROM; break;
    case C::acc_copy: case C::acc_reduction: a.flags = TO | FROM; break;
    case C::acc_create: break;
    case C::acc_delete: a.flags = DELETE; break;
    case C::acc_present: a.flags = PRESENT; break;
    default: refuse(d, "this clause (" + opName(d) + ") on " + name);
    }
    for (Value b : acc::getBounds(d)) {
      auto x = b.getDefiningOp<acc::DataBoundsOp>();
      if (!x.getLowerbound() || !x.getUpperbound()) refuse(d, "a part of an array it cannot tell the ends of (" + name + ")");
      a.section.push_back({x.getLowerbound(), x.getUpperbound()});
    }
    return a;
  }
  static void data(ValueRange vars, std::vector<Array> &to) {
    for (Value v : vars) {
      Operation *d = v.getDefiningOp();
      std::optional<Array> a;
      if (auto m = dyn_cast_or_null<omp::MapInfoOp>(d)) a = omp_(m); else if (d && isa<ACC_DATA_ENTRY_OPS>(d)) a = acc_(d); else if (d) refuse(d, "this data clause");
      if (!a) continue;
      bool known = false;
      for (auto &x : to) if (same(x.var, a->var)) { known = true; x.flags |= a->flags; }
      if (!known) to.push_back(*a);
    }
  }

  /** The directive gone, its loops plain; what comes before them stays before them. */
  void lower() {
    if (auto t = dyn_cast<omp::TargetOp>(op)) {
      if (t.getDevice()) refuse(op, "the clause device");
      if (t.getIsDevicePtrVars().size() || t.getHasDeviceAddrVars().size()) refuse(op, "the clause is_device_ptr or has_device_addr");
      if (t.getInReductionVars().size() || t.getMapIterated().size() || t.getAllocateVars().size() || t.getDynGroupprivateSize()) refuse(op, "a clause it does not know");
      cond = t.getIfExpr();
      data(t.getMapVars(), arrays);
      auto ia = cast<omp::BlockArgOpenMPOpInterface>(op);
      OpBuilder b(op);
      for (auto [a, v] : llvm::zip(ia.getHostEvalBlockArgs(), ia.getHostEvalVars())) a.replaceAllUsesWith(v);
      for (auto [a, v] : llvm::zip(ia.getMapBlockArgs(), ia.getMapVars())) {
        if (a.use_empty()) continue;
        Value p = v.getDefiningOp<omp::MapInfoOp>().getVarPtr();
        if (p.getType() != a.getType() && fir::unwrapRefType(p.getType()) == a.getType()) p = fir::LoadOp::create(b, loc, p);
        if (p.getType() != a.getType()) p = fir::ConvertOp::create(b, loc, a.getType(), p);
        a.replaceAllUsesWith(p);
      }
      clauses(t);
    } else {
      auto common = [&](auto p) {
        if (p.getSelfCond() || p.getSelfAttr()) refuse(op, "the clause self");
        cond = p.getIfCond();
        if (auto d = p.getDefaultAttr(); d && *d == acc::ClauseDefaultValue::Present) implicit = PRESENT;
        data(p.getDataClauseOperands(), arrays);
        for (Value v : p.getDataClauseOperands()) v.replaceAllUsesExcept(acc::getVar(v.getDefiningOp()), op);
        if (p.getPrivateOperands().size() || p.getFirstprivateOperands().size() || p.getReductionOperands().size())
          for (auto vs : {p.getPrivateOperands(), p.getFirstprivateOperands(), p.getReductionOperands()}) for (Value v : vs) before.push_back(v.getDefiningOp());
      };
      if (auto p = dyn_cast<acc::ParallelOp>(op)) common(p);
      else if (auto k = dyn_cast<acc::KernelsOp>(op)) common(k);
      else refuse(op, "a serial region");
    }
    if (!op->getRegion(0).hasOneBlock()) refuse(op, "a loop left part-way (exit, return, go to or do while)");
    // (Clauses of OpenACC's that stand before the construct.)
    for (Operation *d : before) if (d) { d->dropAllReferences(); }
    directives(op->getRegion(0).front());
    if (nest.empty()) refuse(op, "no loop with a parallel directive directly in the region");
    // Beside the loop there may be only what works out its bounds and its arrays' shapes: that is done on the processor.
    if (nest[0]->getBlock() != &op->getRegion(0).front()) refuse(nest[0], "a loop that is not directly in the region");
    for (Operation &o : op->getRegion(0).front()) {
      if (&o == nest[0].getOperation() || o.hasTrait<OpTrait::IsTerminator>() || isMemoryEffectFree(&o) || isa<fir::DeclareOp, fir::DummyScopeOp, fir::AllocaOp, fir::BoxDimsOp>(o)) continue;
      if (auto l = dyn_cast<fir::LoadOp>(o); l && (fir::isa_box_type(l.getType()) || shared(l.getMemref()))) continue;
      if (auto x = dyn_cast<fir::StoreOp>(o); x && (isLocal(x.getMemref()) || fir::isa_box_type(x.getValue().getType()))) continue;
      refuse(&o, "a statement of the region outside its loop");
    }
    inlined(op);
    op = nullptr;
    OpBuilder b = OpBuilder::atBlockBegin(nest.back().getBody());
    for (auto [v, from] : firsts) fir::StoreOp::create(b, loc, fir::LoadOp::create(b, loc, from), v);
    powers();
    hoist();
    outside();
  }
  std::vector<Operation *> before;
  std::map<std::pair<const void *, unsigned>, Operation *> described; // a descriptor's dimensions, once asked for

  bool isLocal(Value v) { Value r = root(v); return llvm::is_contained(locals, r); }
  bool isReduced(Value v) { for (auto &r : reductions) if (same(r.var, v)) return true; return false; }
  Block *body() { return nest.back().getBody(); }

  /** Powers by a constant are written out as products here, in the order the C compiler's own library has, for the card and the processor alike: LLVM would choose another order for the processor's. */
  void powers() {
    nest[0]->walk([](math::FPowIOp o) {
      APInt e;
      if (!matchPattern(o.getRhs(), m_ConstantInt(&e)) || e.getSignificantBits() > 32) return;
      OpBuilder b(o);
      auto l = o.getLoc();
      int64_t n = e.getSExtValue();
      Value a = o.getLhs(), r;
      for (uint64_t k = n < 0 ? -n : n; k; k >>= 1) {
        if (k & 1) r = r ? arith::MulFOp::create(b, l, r, a).getResult() : a;
        if (k > 1) a = arith::MulFOp::create(b, l, a, a);
      }
      auto one = [&] { return arith::ConstantOp::create(b, l, b.getFloatAttr(a.getType(), 1.0)).getResult(); };
      if (!r) r = one();
      if (n < 0) r = arith::DivFOp::create(b, l, one(), r);
      o.getResult().replaceAllUsesWith(r);
      o.erase();
    });
  }
  /** What does not change in the loops is worked out before them, on the processor: names, shapes, descriptors, the numbers read there. */
  void hoist() {
    Operation *front = nest[0];
    std::function<void(Block &)> in = [&](Block &b) {
      for (Operation &o : llvm::make_early_inc_range(b)) {
        for (auto &r : o.getRegions()) for (auto &x : r) in(x);
        if (o.getNumRegions() || o.hasTrait<OpTrait::IsTerminator>()) continue;
        bool free = true;
        for (Value v : o.getOperands()) {
          Operation *d = v.getDefiningOp();
          Operation *owner = d ? d : cast<BlockArgument>(v).getOwner()->getParentOp();
          if (front->isAncestor(owner)) free = false;
        }
        if (!free) continue;
        if (auto l = dyn_cast<fir::LoadOp>(o)) {
          Type t = l.getType();
          if (!fir::isa_box_type(t) && (!isScalar(t) || !shared(l.getMemref()) || isLocal(l.getMemref()) || isReduced(l.getMemref()))) continue;
        } else if (!isa<fir::DeclareOp, fir::AddrOfOp, fir::ShapeOp, fir::ShapeShiftOp, fir::ShiftOp, fir::BoxAddrOp, fir::BoxDimsOp, fir::ConvertOp, fir::DummyScopeOp, fir::UndefOp,
                        arith::ConstantOp, arith::AddIOp, arith::SubIOp, arith::MulIOp, arith::MaxSIOp, arith::MinSIOp, arith::CmpIOp, arith::SelectOp, arith::ExtSIOp, arith::IndexCastOp>(o)
                   && !(isa<fir::EmboxOp>(o) && !cast<fir::EmboxOp>(o).getSlice()) && !(isa<fir::ReboxOp>(o) && !cast<fir::ReboxOp>(o).getSlice())) continue;
        o.moveBefore(front);
      }
    };
    in(*nest[0].getBody());
  }
  /** A number by itself (not an array's element) declared outside the loops: the same one for all iterations. */
  static bool shared(Value place) { Value r = root(place); return isScalar(fir::unwrapRefType(r.getType())) && !r.getDefiningOp<fir::ArrayCoorOp>() && !r.getDefiningOp<fir::CoordinateOp>(); }

  /** Between collapsed loops there may be nothing that does anything. */
  void outside() {
    for (size_t i = 0; i + 1 < nest.size(); i++)
      for (Operation &o : *nest[i].getBody())
        if (&o != nest[i + 1].getOperation() && !o.hasTrait<OpTrait::IsTerminator>() && !isMemoryEffectFree(&o)) refuse(&o, "a statement between loops that are collapsed");
  }
};

// ---- the loops as WGSL

enum Mode { Exact, Single };
struct Val {
  enum K { None, Scalar, Place, Address, Box, Shape, Slice } k = None;
  string s;             // Scalar: its text. Place: a variable's name. Address: how far into the array, in words (a private one: in elements)
  int buf = -1;         // the array, or -1 for a private one,
  string own;           // which has this name
  Strings low, ext, step; // Box: the lower bounds, extents, and steps in words (elements). Shape: bounds and extents. Slice: from, to ("" for one element) and step
};

struct Shader {
  Marked &r;
  Mode mode;
  bool f64 = false;
  std::ostringstream out;
  int next = 0, depth = 1;
  DenseMap<Value, Val> env;
  std::vector<Value> scalars; // taken along by value: a number, or the place of a reduction's variable
  std::vector<string> loopVars;
  std::vector<std::vector<string>> results;
  std::map<string, string> localText;
  Shader(Marked &r, Mode m) : r(r), mode(m) {}

  void line(const string &t) { out << string(depth * 2, ' ') << t << "\n"; }
  string fresh(const char *p) { return p + S(next++); }
  string type(char k) {
    switch (k) {
    case 'f': return "f32";
    case 'd': f64 = true; return mode == Exact ? "vec2u" : "f32";
    case 'b': return "bool";
    default: return "i32";
    }
  }
  bool exact(char k) { if (k == 'd') f64 = true; return k == 'd' && mode == Exact; }

  static string bits(uint32_t u) { char b[40]; snprintf(b, sizeof b, "0x%xu", u); return b; }
  string constant(char k, const APFloat &v, Operation *o) {
    if (k == 'd') {
      f64 = true;
      uint64_t u = v.bitcastToAPInt().getZExtValue();
      if (mode == Exact) return "vec2u(" + bits(u) + ", " + bits(u >> 32) + ")";
      float f = (float)v.convertToDouble();
      if (std::isinf(f) && v.isFinite()) f = v.isNegative() ? -3.40282347e38f : 3.40282347e38f; // (where a largest or smallest begins)
      uint32_t h; memcpy(&h, &f, 4);
      return "bitcast<f32>(" + string(std::isfinite(f) ? "" : "P[0] ^ ") + bits(h) + ")";
    }
    // (WGSL refuses a constant that is not a number: it is hidden behind a zero.)
    return "bitcast<f32>(" + string(v.isFinite() ? "" : "P[0] ^ ") + bits((uint32_t)v.bitcastToAPInt().getZExtValue()) + ")";
  }

  // ---- arrays and variables
  int array(Value v, Operation *o) {
    for (size_t i = 0; i < r.arrays.size(); i++) if (same(r.arrays[i].var, v)) return i;
    r.arrays.push_back(Array{root(v), r.implicit, nameOf(v), {}, false});
    // (An OpenMP region names every array it uses; what is new here is OpenACC's, without a clause.)
    return r.arrays.size() - 1;
  }
  string number(Value v, Operation *o) { Val x = get(v, o); if (x.k == Val::Scalar) return x.s; if (x.k == Val::Place) return x.s; refuse(o, "an address used as a number"); }
  int scalar(Value v) {
    for (size_t i = 0; i < scalars.size(); i++) if (scalars[i] == v) return i;
    scalars.push_back(v);
    return scalars.size() - 1;
  }
  int wordsOf(Type t, Operation *o) {
    int n = bytes(t, o);
    if (n % 4) refuse(o, "numbers of 8 or 16 bits, or a logical that is not of 32");
    if (t.isInteger(64)) refuse(o, "64-bit integers in an array");
    return n / 4;
  }
  Val shapeOf(Value v, Operation *o) {
    Val s; s.k = Val::Shape;
    Operation *d = v.getDefiningOp();
    if (auto x = dyn_cast_or_null<fir::ShapeOp>(d)) for (auto e : x.getExtents()) s.low.push_back("1"), s.ext.push_back(number(e, o));
    else if (auto x = dyn_cast_or_null<fir::ShapeShiftOp>(d)) for (size_t i = 0; i < x.getPairs().size(); i += 2) s.low.push_back(number(x.getPairs()[i], o)), s.ext.push_back(number(x.getPairs()[i + 1], o));
    else if (auto x = dyn_cast_or_null<fir::ShiftOp>(d)) for (auto e : x.getOrigins()) s.low.push_back(number(e, o));
    else refuse(o, "an array whose shape cannot be told");
    return s;
  }
  /** An array with its shape: by the shape said beside it, by its descriptor, or by its type. */
  Val boxed(Value m, Value shape, Operation *o) {
    Val a = get(m, o), b = a;
    b.k = Val::Box;
    if (shape) {
      Val s = shapeOf(shape, o);
      b.low = s.low;
      if (a.k == Val::Box && s.ext.empty()) return b;
      b.ext = s.ext;
    }
    if (a.k == Val::Box) { if (!shape) b.low.assign(b.ext.size(), "1"); return b; }
    if (a.k != Val::Address) refuse(o, "an array it cannot find");
    Type t = elementOf(m.getType());
    if (!shape) {
      auto q = arrayOf(m.getType());
      if (q.hasDynamicExtents()) refuse(o, "an array whose shape cannot be told");
      for (auto n : q.getShape()) b.low.push_back("1"), b.ext.push_back(S(n));
    }
    string step = a.buf < 0 ? "1" : S(wordsOf(t, o));
    b.step.clear();
    for (auto &e : b.ext) { b.step.push_back(step); step += " * " + e; }
    return b;
  }
  Val sliced(Val b, Value slice, Operation *o) {
    auto s = slice.getDefiningOp<fir::SliceOp>();
    if (!s || s.getFields().size() || s.getSubstr().size()) refuse(o, "a part of an array of derived type");
    Val c = b;
    c.low.clear(); c.ext.clear(); c.step.clear();
    auto t = s.getTriples();
    for (size_t i = 0; i < b.ext.size(); i++) {
      string from = number(t[3 * i], o);
      c.s = "(" + c.s + " + (" + from + " - " + b.low[i] + ") * " + b.step[i] + ")";
      if (t[3 * i + 1].getDefiningOp<fir::UndefOp>()) continue;
      string by = number(t[3 * i + 2], o), to = number(t[3 * i + 1], o);
      c.low.push_back("1");
      c.ext.push_back("max(0, (" + to + " - " + from + " + " + by + ") / " + by + ")");
      c.step.push_back(b.step[i] + " * " + by);
    }
    return c;
  }
  Val get(Value v, Operation *o) {
    if (auto i = env.find(v); i != env.end()) return i->second;
    Operation *d = v.getDefiningOp();
    if (d && r.nest[0]->isAncestor(d)) { op(d); return env[v]; }
    Type t = v.getType();
    if (isScalar(t)) {
      if (d && d->hasTrait<OpTrait::ConstantLike>()) { op(d); return env[v]; }
      if (t.isInteger(64)) {
        auto c = dyn_cast_or_null<fir::ConvertOp>(d);
        if (!c || kindOf(c.getValue().getType(), o) != 'i') refuse(o, "arithmetic with 64-bit integers");
        return env[v] = get(c.getValue(), o);
      }
      kindOf(t, o);
      return env[v] = Val{Val::Scalar, "c" + S(scalar(v))};
    }
    Value from = root(v);
    if (llvm::is_contained(r.locals, from)) {
      Type u = fir::unwrapRefType(from.getType());
      auto i = llvm::find(r.locals, from) - r.locals.begin();
      string n = "p" + S(i);
      if (auto s = dyn_cast<fir::SequenceType>(u)) {
        int64_t size = 1;
        for (auto e : s.getShape()) size *= e;
        if (size * bytes(s.getEleTy(), o) > 4096) refuse(o, "a private array of more than 4 KB");
        localText[n] = "array<" + type(kindOf(s.getEleTy(), o)) + ", " + S(size) + ">";
        Val a{Val::Address, "0"};
        a.own = n;
        if (fir::isa_box_type(v.getType())) { Val b = a; b.k = Val::Box; string step = "1"; for (auto e : s.getShape()) { b.low.push_back("1"); b.ext.push_back(S(e)); b.step.push_back(step); step += " * " + S(e); } a = b; }
        return env[v] = a;
      }
      localText[n] = type(kindOf(u, o));
      return env[v] = Val{Val::Place, n};
    }
    for (size_t i = 0; i < r.reductions.size(); i++) if (same(r.reductions[i].var, v)) return env[v] = Val{Val::Place, "r" + S(i)};
    if (!elementOf(from.getType()) && !elementOf(t)) {
      Type u = fir::unwrapRefType(from.getType());
      if (isScalar(u)) refuse(o, nameOf(v) + " is set in the loop, but all its iterations share it: name it in private or reduction");
      bytes(u, o);
    }
    Val a{Val::Address, "0"};
    a.buf = array(v, o);
    a.s = "o" + S(a.buf);
    if (fir::isa_box_type(t)) {
      // (Its shape is the descriptor's, read on the processor.)
      a.k = Val::Box;
      auto s = arrayOf(t);
      if (!s) refuse(o, "a descriptor that is not an array's");
      OpBuilder b(r.nest[0]);
      wordsOf(s.getEleTy(), o);
      for (unsigned i = 0; i < s.getDimension(); i++) {
        Operation *&dims = r.described[{v.getAsOpaquePointer(), i}];
        if (!dims) dims = fir::BoxDimsOp::create(b, r.loc, b.getIndexType(), b.getIndexType(), b.getIndexType(), v, arith::ConstantIndexOp::create(b, r.loc, i));
        a.low.push_back("1");
        a.ext.push_back("c" + S(scalar(dims->getResult(1))));
        a.step.push_back("(c" + S(scalar(dims->getResult(2))) + " / 4)");
      }
    }
    return env[v] = a;
  }
  string word(const Val &p, const string &more = "") { return "B" + S(p.buf) + "[" + p.s + more + "]"; }
  string load(const Val &p, char k, Operation *o) {
    if (p.k == Val::Place) return p.s;
    if (p.k != Val::Address) refuse(o, "a place it cannot find");
    if (p.buf < 0) return p.own + "[" + p.s + "]";
    auto rd = [&](const string &w) { return r.arrays[p.buf].atomic ? "atomicLoad(&" + w + ")" : w; };
    switch (k) {
    case 'f': return "bitcast<f32>(" + rd(word(p)) + ")";
    case 'i': return "bitcast<i32>(" + rd(word(p)) + ")";
    case 'd': { f64 = true; string w = "vec2u(" + word(p) + ", " + word(p, " + 1") + ")"; return mode == Exact ? w : "s_load(" + w + ")"; }
    case 'l': refuse(o, "64-bit integers in an array");
    default: refuse(o, "truth values in memory");
    }
  }
  void store(const Val &p, char k, const string &v, Operation *o) {
    if (p.k == Val::Place) return line(p.s + " = " + v + ";");
    if (p.k != Val::Address) refuse(o, "a place it cannot find");
    if (p.buf < 0) return line(p.own + "[" + p.s + "] = " + v + ";");
    r.arrays[p.buf].written = true;
    if (k == 'd') {
      f64 = true;
      string t = fresh("w");
      line("let " + t + " = " + (mode == Exact ? v : "s_store(" + v + ")") + ";");
      return line(word(p) + " = " + t + ".x; " + word(p, " + 1") + " = " + t + ".y;");
    }
    if (k != 'f' && k != 'i') refuse(o, k == 'l' ? "64-bit integers in an array" : "truth values in memory");
    if (r.arrays[p.buf].atomic) return line("atomicStore(&" + word(p) + ", bitcast<u32>(" + v + "));");
    line(word(p) + " = bitcast<u32>(" + v + ");");
  }

  // ---- numbers
  string binary(char c, char k, const string &a, const string &b) {
    if (exact(k)) return string(c == '+' ? "d_add" : c == '-' ? "d_sub" : c == '*' ? "d_mul" : "d_div") + "(" + a + ", " + b + ")";
    return "(" + a + " " + c + " " + b + ")";
  }
  /** p: < <= ==, each false where either is not a number. */
  string ordered(char k, const string &p, const string &a, const string &b) {
    if (exact(k)) return string(p == "<" ? "d_lt" : p == "<=" ? "d_le" : "d_eq") + "(" + a + ", " + b + ")";
    return "(" + a + " " + p + " " + b + ")";
  }
  string most(const string &f, char k, const string &a, const string &b) { return (exact(k) ? "d_" + f : f) + "(" + a + ", " + b + ")"; }
  string widened(char k, const string &a) { f64Library = true; return exact(k) ? a : "d_from_f32(" + a + ")"; }
  string narrowed(char k, const string &a) { return exact(k) ? a : "d_to_f32(" + a + ")"; }
  bool f64Library = false;
  string function(const string &f, char k, const string &a) {
    // (WGSL's own exp, log, sin, cos and pow are only roughly right: every one is worked in 64 bits.)
    if (f == "exp" || f == "log" || f == "sin" || f == "cos") return narrowed(k, "d_" + f + "(" + widened(k, a) + ")");
    if (f == "-") return exact(k) ? "d_neg(" + a + ")" : "(-" + a + ")";
    return (exact(k) ? "d_" + f : f) + "(" + a + ")";
  }
  string converted(char from, char to, const string &a, Operation *o) {
    if (to == 'l') { if (from != 'i' && from != 'l') refuse(o, "arithmetic with 64-bit integers"); return a; }
    if (from == 'l') from = 'i';
    if (from == to) return a;
    if (to == 'd') { if (from == 'b') refuse(o, "a truth value as a number"); return exact('d') ? (from == 'f' ? "d_from_f32(" : "d_from_i32(") + a + ")" : from == 'f' ? a : "f32(" + a + ")"; }
    if (from == 'd') { if (exact('d')) return (to == 'f' ? "d_to_f32(" : "d_to_i32(") + a + ")"; return to == 'f' ? a : "i32(" + a + ")"; }
    if (from == 'b') return to == 'i' ? "select(0, 1, " + a + ")" : "select(0.0, 1.0, " + a + ")";
    if (to == 'b') return "(" + a + " != 0)";
    return type(to) + "(" + a + ")";
  }

  void def(Value v, const string &t) { string n = fresh("v"); line("let " + n + " = " + t + ";"); env[v] = Val{Val::Scalar, n}; }
  void block(Block &b) { for (Operation &o : b) op(&o); }

  void op(Operation *o) {
    string n = opName(o);
    auto R = [&](int i = 0) { return o->getResult(i); };
    auto A = [&](int i) { return o->getOperand(i); };
    auto K = [&](Value v) { return kindOf(v.getType(), o); };
    auto s = [&](int i) { return number(A(i), o); };
    if (!isa<fir::StoreOp>(o)) for (Value v : o->getOperands()) if (Operation *d = v.getDefiningOp(); d && isa<fir::LoadOp>(d) && d->hasAttr("ossys.atomic")) return; // (part of an atomic update)
    if (auto c = dyn_cast<arith::ConstantOp>(o)) {
      if (auto f = dyn_cast<FloatAttr>(c.getValue())) { env[R()] = Val{Val::Scalar, constant(K(R()), f.getValue(), o)}; return; }
      auto i = dyn_cast<IntegerAttr>(c.getValue());
      if (!i) refuse(o, "a constant that is an array");
      if (R().getType().isInteger(1)) { env[R()] = Val{Val::Scalar, i.getValue().isZero() ? "false" : "true"}; return; }
      K(R());
      int64_t v = i.getValue().getSExtValue();
      if (v > INT32_MAX || v < INT32_MIN) refuse(o, "an integer past 32 bits");
      env[R()] = Val{Val::Scalar, v == INT32_MIN ? "(-2147483647 - 1)" : v < 0 ? "(" + S(v) + ")" : S(v)};
      return;
    }
    if (n == "fir.dummy_scope" || n == "fir.undefined" || n == "fir.shape" || n == "fir.shape_shift" || n == "fir.shift" || n == "fir.slice") return;
    static const std::map<string, char> binaries = {{"arith.addf", '+'}, {"arith.subf", '-'}, {"arith.mulf", '*'}, {"arith.divf", '/'}, {"arith.addi", '+'}, {"arith.subi", '-'},
      {"arith.muli", '*'}, {"arith.divsi", '/'}, {"arith.remsi", '%'}, {"arith.andi", '&'}, {"arith.ori", '|'}, {"arith.xori", '^'}};
    if (auto i = binaries.find(n); i != binaries.end()) {
      char k = K(R());
      if (k == 'l') refuse(o, "arithmetic with 64-bit integers");
      if (k == 'b' && i->second == '^') return def(R(), "(" + s(0) + " != " + s(1) + ")");
      return def(R(), binary(i->second, k, s(0), s(1)));
    }
    if (n == "arith.shli" || n == "arith.shrsi") {
      if (K(R()) != 'i') refuse(o, "arithmetic with 64-bit integers");
      return def(R(), "(" + s(0) + (n == "arith.shli" ? " << " : " >> ") + "u32(" + s(1) + "))");
    }
    static const std::map<string, string> functions = {{"math.sqrt", "sqrt"}, {"math.absf", "abs"}, {"arith.negf", "-"}, {"math.exp", "exp"}, {"math.sin", "sin"}, {"math.cos", "cos"},
      {"math.log", "log"}, {"math.trunc", "trunc"}, {"math.absi", "abs"}};
    if (auto i = functions.find(n); i != functions.end()) {
      if (K(R()) == 'l') refuse(o, "arithmetic with 64-bit integers");
      return def(R(), function(i->second, K(R()), s(0)));
    }
    if (n == "math.powf") { string a = widened(K(R()), s(0)), b = widened(K(R()), s(1)); return def(R(), narrowed(K(R()), "d_pow(" + a + ", " + b + ")")); }
    if (n == "math.fpowi") { if (K(A(1)) != 'i') refuse(o, "a power by a 64-bit integer"); f64Library |= exact(K(R())); powi |= !exact(K(R())); return def(R(), (exact(K(R())) ? "d_powi(" : "f_powi(") + s(0) + ", " + s(1) + ")"); }
    if (n == "math.copysign") {
      if (exact(K(R()))) return def(R(), "d_copysign(" + s(0) + ", " + s(1) + ")");
      return def(R(), "bitcast<f32>((bitcast<u32>(" + s(0) + ") & 0x7fffffffu) | (bitcast<u32>(" + s(1) + ") & 0x80000000u))");
    }
    if (n == "arith.maxnumf" || n == "arith.maximumf" || n == "arith.maxsi" || n == "arith.minnumf" || n == "arith.minimumf" || n == "arith.minsi") {
      if (K(R()) == 'l') refuse(o, "arithmetic with 64-bit integers");
      return def(R(), most(n.substr(6, 3), K(R()), s(0), s(1)));
    }
    if (n == "arith.select") {
      if (!isScalar(R().getType())) refuse(o, "a choice between arrays");
      return def(R(), "select(" + s(2) + ", " + s(1) + ", " + s(0) + ")");
    }
    if (auto c = dyn_cast<arith::CmpIOp>(o)) {
      static const char *p[] = {"==", "!=", "<", "<=", ">", ">="};
      if ((int)c.getPredicate() > 5) refuse(o, "a comparison without sign");
      return def(R(), "(" + s(0) + " " + p[(int)c.getPredicate()] + " " + s(1) + ")");
    }
    if (auto c = dyn_cast<arith::CmpFOp>(o)) {
      using P = arith::CmpFPredicate;
      char k = K(A(0));
      string a = s(0), b = s(1);
      switch (c.getPredicate()) {
      case P::OEQ: return def(R(), ordered(k, "==", a, b));
      case P::OLT: return def(R(), ordered(k, "<", a, b));
      case P::OLE: return def(R(), ordered(k, "<=", a, b));
      case P::OGT: return def(R(), ordered(k, "<", b, a));
      case P::OGE: return def(R(), ordered(k, "<=", b, a));
      case P::ONE: return def(R(), "(" + ordered(k, "<", a, b) + " || " + ordered(k, "<", b, a) + ")");
      case P::UNE: return def(R(), "!" + ordered(k, "==", a, b));
      case P::UGE: return def(R(), "!" + ordered(k, "<", a, b));
      case P::UGT: return def(R(), "!" + ordered(k, "<=", a, b));
      case P::ULE: return def(R(), "!" + ordered(k, "<", b, a));
      case P::ULT: return def(R(), "!" + ordered(k, "<=", b, a));
      default: refuse(o, "a test for not-a-number");
      }
    }
    if (n == "arith.index_cast" || n == "arith.extsi" || n == "arith.trunci" || n == "arith.extf" || n == "arith.truncf" || n == "arith.sitofp" || n == "arith.fptosi") {
      env[R()] = Val{Val::Scalar, converted(K(A(0)), K(R()), s(0), o)};
      return;
    }
    if (n == "fir.no_reassoc") { env[R()] = get(A(0), o); return; }
    if (n == "fir.convert") {
      if (!isScalar(A(0).getType()) || !isScalar(R().getType())) {
        Type a = elementOf(A(0).getType()), b = elementOf(R().getType());
        if (!a || a != b) refuse(o, "an address turned into something else");
        env[R()] = get(A(0), o);
        return;
      }
      env[R()] = Val{Val::Scalar, "(" + converted(K(A(0)), K(R()), s(0), o) + ")"};
      return;
    }
    if (auto d = dyn_cast<fir::DeclareOp>(o)) { env[R()] = get(d.getMemref(), o); return; }
    if (n == "fir.box_addr") { Val v = get(A(0), o); if (v.k == Val::Box) v.k = Val::Address; env[R()] = v; return; }
    if (auto e = dyn_cast<fir::EmboxOp>(o)) {
      if (!elementOf(e.getMemref().getType())) refuse(o, "a descriptor of a single number");
      Val b = boxed(e.getMemref(), e.getShape(), o);
      if (e.getSlice()) b = sliced(b, e.getSlice(), o);
      b.low.assign(b.ext.size(), "1");
      env[R()] = b;
      return;
    }
    if (auto e = dyn_cast<fir::ReboxOp>(o)) {
      Val b = boxed(e.getBox(), e.getSlice() ? e.getShape() : Value(), o);
      if (e.getSlice()) b = sliced(b, e.getSlice(), o);
      b.low.assign(b.ext.size(), "1");
      env[R()] = b;
      return;
    }
    if (n == "fir.box_dims") {
      Val v = get(A(0), o);
      IntegerAttr d;
      if (v.k != Val::Box || !matchPattern(A(1), m_Constant(&d))) refuse(o, "an array's descriptor");
      env[R(0)] = Val{Val::Scalar, v.low[d.getInt()]};
      env[R(1)] = Val{Val::Scalar, v.ext[d.getInt()]};
      env[R(2)] = Val{Val::Scalar, "(" + v.step[d.getInt()] + " * 4)"};
      return;
    }
    if (auto c = dyn_cast<fir::ArrayCoorOp>(o)) {
      if (c.getTypeparams().size()) refuse(o, "characters");
      Val b = boxed(c.getMemref(), c.getShape(), o);
      if (c.getSlice()) b = sliced(b, c.getSlice(), o);
      string at = b.s;
      size_t i = 0;
      for (Value x : c.getIndices()) { at += " + (" + number(x, o) + " - " + b.low[i] + ") * " + b.step[i]; i++; }
      string v = fresh("a");
      line("let " + v + " = " + at + ";");
      Val a = b;
      a.k = Val::Address;
      a.s = v;
      env[R()] = a;
      return;
    }
    if (n == "fir.alloca") { r.locals.push_back(R()); return; }
    if (n == "fir.load") {
      if (o->hasAttr("ossys.atomic")) return; // (its store does it all)
      if (fir::isa_box_type(R().getType())) { env[R()] = get(A(0), o); return; }
      return def(R(), load(get(A(0), o), K(R()), o));
    }
    if (auto x = dyn_cast<fir::StoreOp>(o)) {
      if (o->hasAttr("ossys.atomic")) return atomic(x);
      if (fir::isa_box_type(x.getValue().getType())) refuse(o, "an array's descriptor changed in the loop");
      return store(get(x.getMemref(), o), K(x.getValue()), number(x.getValue(), o), o);
    }
    if (auto l = dyn_cast<fir::DoLoopOp>(o)) {
      std::vector<string> vs;
      for (auto [a, i] : llvm::zip(l.getRegionIterArgs(), l.getInitArgs())) {
        string v = fresh("x");
        line("var " + v + ": " + type(kindOf(a.getType(), o)) + " = " + number(i, o) + ";");
        vs.push_back(v);
        env[a] = Val{Val::Place, v};
      }
      string k = fresh("k"), lb = number(l.getLowerBound(), o), ub = number(l.getUpperBound(), o), st = number(l.getStep(), o), i = fresh("i"), count = fresh("n");
      line("let " + count + " = (" + ub + " - " + lb + " + " + st + ") / " + st + ";");
      line("for (var " + k + " = 0; " + k + " < " + count + "; " + k + "++) {");
      depth++;
      line("let " + i + " = " + lb + " + " + k + " * " + st + ";");
      env[l.getInductionVar()] = Val{Val::Scalar, i};
      results.push_back(vs);
      block(*l.getBody());
      results.pop_back();
      depth--;
      line("}");
      size_t skip = l->getNumResults() - vs.size();
      if (skip) def(R(0), lb + " + max(0, " + count + ") * " + st);
      for (size_t j = 0; j < vs.size(); j++) env[R(j + skip)] = Val{Val::Scalar, vs[j]};
      return;
    }
    if (auto f = dyn_cast<fir::IfOp>(o)) {
      std::vector<string> vs;
      for (Value x : f.getResults()) { string v = fresh("x"); line("var " + v + ": " + type(kindOf(x.getType(), o)) + ";"); vs.push_back(v); env[x] = Val{Val::Scalar, v}; }
      results.push_back(vs);
      line("if (" + number(f.getCondition(), o) + ") {");
      depth++; block(f.getThenRegion().front()); depth--;
      if (!f.getElseRegion().empty()) { line("} else {"); depth++; block(f.getElseRegion().front()); depth--; }
      line("}");
      results.pop_back();
      return;
    }
    if (n == "fir.result") {
      if (results.empty()) return;
      auto &v = results.back();
      std::vector<string> t;
      size_t skip = o->getNumOperands() - v.size();
      for (size_t i = 0; i < v.size(); i++) { t.push_back(fresh("t")); line("let " + t[i] + " = " + s(i + skip) + ";"); }
      for (size_t i = 0; i < v.size(); i++) line(v[i] + " = " + t[i] + ";");
      return;
    }
    if (n == "fir.address_of") { get(R(), o); return; }
    if (auto c = dyn_cast<fir::CallOp>(o)) {
      string f = c.getCallee() ? c.getCallee()->getLeafReference().str() : "";
      if (f == "llvm.trunc.f32" || f == "llvm.trunc.f64") return def(R(), function("trunc", K(R()), s(0)));
      if (f.find("FortranAio") != string::npos) refuse(o, "printing, or reading and writing files");
      if (f.find("FortranA") != string::npos) refuse(o, "a call of Fortran's runtime (" + f.substr(f.find("FortranA") + 8) + ")");
      if (f.empty()) refuse(o, "a call through a pointer");
      refuse(o, "a call of " + (!f.rfind("_Q", 0) && f.rfind('P') != string::npos ? f.substr(f.rfind('P') + 1) : f));
    }
    if (n == "fir.allocmem" || n == "fir.freemem") refuse(o, "an array made in the loop (a whole-array expression may need one)");
    if (n == "fir.coordinate_of" || n == "fir.field_index") refuse(o, "a derived type");
    if (n == "fir.iterate_while" || o->getNumRegions()) refuse(o, "a loop left part-way (exit, return, go to or do while)");
    if (!n.rfind("math.", 0)) refuse(o, "the function " + n.substr(5));
    refuse(o, "the operation " + n);
  }
  bool powi = false;

  /** x = x + e, or the like, as one act: the load, what is done with it and the store were made by Marked::atomic. */
  void atomic(fir::StoreOp st) {
    Val p = get(st.getMemref(), st);
    if (p.k != Val::Address || p.buf < 0) refuse(st, "an atomic update of a number by itself: use a reduction");
    if (!r.arrays[p.buf].atomic) { r.arrays[p.buf].atomic = true; again = true; }
    r.arrays[p.buf].written = true;
    Operation *d = st.getValue().getDefiningOp();
    auto isOld = [&](Value v) { auto l = v.getDefiningOp<fir::LoadOp>(); return l && l->hasAttr("ossys.atomic") && l.getMemref() == st.getMemref(); };
    if (!d || d->getNumOperands() != 2 || isOld(d->getOperand(0)) == isOld(d->getOperand(1))) refuse(st, "an atomic update other than adding, multiplying, or taking the largest or smallest");
    bool first = isOld(d->getOperand(0));
    string n = opName(d), e = number(d->getOperand(first ? 1 : 0), st), at = "&" + word(p);
    char k = kindOf(st.getValue().getType(), st);
    if (n == "arith.addi") return line("atomicAdd(" + at + ", bitcast<u32>(" + e + "));");
    if (n == "arith.subi" && first) return line("atomicSub(" + at + ", bitcast<u32>(" + e + "));");
    static const std::map<string, string> ops = {{"arith.addf", "+"}, {"arith.mulf", "*"}, {"arith.muli", "*"}, {"arith.subf", "-"}, {"arith.maxsi", "max"}, {"arith.minsi", "min"}, {"arith.maxnumf", "max"},
      {"arith.minnumf", "min"}, {"arith.maximumf", "max"}, {"arith.minimumf", "min"}};
    auto i = ops.find(n);
    if (i == ops.end() || (n == "arith.subf" && !first)) refuse(st, "an atomic update other than adding, multiplying, or taking the largest or smallest");
    string was = fresh("q"), got = fresh("q"), old = "bitcast<" + type(k) + ">(" + was + ")";
    string now = i->second.size() == 1 ? old + " " + i->second + " " + e : i->second + "(" + old + ", " + e + ")";
    line("var " + was + " = atomicLoad(" + at + ");");
    line("loop { let " + got + " = atomicCompareExchangeWeak(" + at + ", " + was + ", bitcast<u32>(" + now + ")); if (" + got + ".exchanged) { break; } " + was + " = " + got + ".old_value; }");
  }
  bool again = false;

  // ---- the whole
  string combine(const string &f, char k, const string &a, const string &b) {
    if (f == "add") return binary('+', k, a, b);
    if (f == "mul") return binary('*', k, a, b);
    if (f == "and" || f == "or" || f == "xor") return "(" + a + (f == "and" ? " & " : f == "or" ? " | " : " ^ ") + b + ")";
    return most(f, k, a, b);
  }
  string beginning(const string &f, char k) {
    if (k == 'i') return f == "mul" ? "1" : f == "max" ? "(-2147483647 - 1)" : f == "min" ? "2147483647" : f == "and" ? "-1" : "0";
    double big = k == 'f' ? 3.4028234663852886e38 : 1.7976931348623157e308;
    APFloat v(f == "add" ? -0.0 : f == "mul" ? 1.0 : f == "max" ? -big : big);
    bool lost;
    if (k == 'f') v.convert(APFloat::IEEEsingle(), APFloat::rmNearestTiesToEven, &lost);
    return constant(k, v, r.nest[0]);
  }
  string write() {
    int n = r.nest.size();
    depth = 2;
    for (int i = 0; i < n; i++) env[r.nest[i].getInductionVar()] = Val{Val::Scalar, "j" + S(i)};
    for (int i = 0; i < n; i++) // (what stands between collapsed loops is only what hoist() could not move)
      for (Operation &o : *r.nest[i].getBody()) if (i + 1 == n || &o != r.nest[i + 1].getOperation()) op(&o);
    string body = out.str();
    if (again) return "";
    auto uses = [&](const string &w) {
      for (size_t q = body.find(w); q != string::npos; q = body.find(w, q + 1))
        if (!isalnum(body[q + w.size()]) && (q == 0 || (!isalnum(body[q - 1]) && body[q - 1] != '_'))) return true;
      return false;
    };
    std::ostringstream o;
    size_t arrays = r.arrays.size(), reds = r.reductions.size();
    auto binding = [](size_t i) { return "@group(0) @binding(" + S(i) + ") var<storage, "; };
    o << binding(0) << "read> P: array<u32>;\n";
    for (size_t i = 0; i < arrays; i++) o << binding(i + 1) << (r.arrays[i].written ? "read_write" : "read") << "> B" << i << ": array<" << (r.arrays[i].atomic ? "atomic<u32>" : "u32") << ">; // " << r.arrays[i].name << "\n";
    if (reds) o << binding(arrays + 1) << "read_write> R: array<u32>;\n";
    if (mode == Single) o << binding(arrays + 1 + !!reds) << "read_write> F: array<atomic<u32>>;\n";
    std::vector<char> rk;
    for (size_t i = 0; i < reds; i++) {
      rk.push_back(kindOf(fir::unwrapRefType(r.reductions[i].var.getType()), r.nest[0]));
      if (rk[i] == 'l') refuse(r.nest[0], "a reduction of a 64-bit integer");
      o << "var<workgroup> W" << i << ": array<" << type(rk[i]) << ", 64>;\n";
    }
    o << "@compute @workgroup_size(64) fn main(@builtin(workgroup_id) wg: vec3u, @builtin(local_invocation_index) li: u32) {\n";
    // P: a nought, how far one invocation's iterations are apart, the first and the end; each loop's start, step and count; each array's beginning in its buffer; the numbers taken along.
    int at = 4 + 3 * n;
    for (size_t i = 0; i < arrays; i++, at++) if (uses("o" + S(i))) o << "  let o" << i << " = bitcast<i32>(P[" << at << "]);\n";
    for (size_t i = 0; i < scalars.size(); i++, at += 2) {
      if (!uses("c" + S(i))) continue;
      char k = kindOf(scalars[i].getType(), r.nest[0]);
      string p = "P[" + S(at) + "]", v = k == 'f' ? "bitcast<f32>(" + p + ")" : k == 'b' ? "(" + p + " != 0u)" : "bitcast<i32>(" + p + ")";
      if (k == 'd') { v = "vec2u(" + p + ", P[" + S(at + 1) + "])"; if (!exact('d')) v = "s_load(" + v + ")"; }
      o << "  let c" << i << " = " << v << ";\n";
    }
    // (Named, so that each has its place in the layout though the loop never touches it.)
    for (size_t i = 0; i < arrays; i++) if (!uses("B" + S(i))) o << "  _ = &B" << i << ";\n";
    if (mode == Single) o << "  _ = &F;\n";
    for (size_t i = 0; i < reds; i++) o << "  var r" << i << " = " << beginning(r.reductions[i].op, rk[i]) << ";\n";
    o << "  for (var it = P[2] + wg.x * 64u + li; it < P[3]; it += P[1]) {\n    var q = it;\n";
    for (int i = n - 1; i >= 0; i--) {
      string t = "P[" + S(6 + 3 * i) + "]";
      o << "    let j" << i << " = bitcast<i32>(P[" << 4 + 3 * i << "]) + i32(" << (i ? "q % " + t : "q") << ") * bitcast<i32>(P[" << 5 + 3 * i << "]);" << (i ? " q /= " + t + ";" : "") << "\n";
    }
    for (auto &[name, t] : localText) o << "    var " << name << ": " << t << ";\n";
    o << body << "  }\n";
    if (reds) {
      for (size_t i = 0; i < reds; i++) o << "  W" << i << "[li] = r" << i << ";\n";
      o << "  workgroupBarrier();\n  if (li == 0u) {\n    for (var k = 1u; k < 64u; k++) {";
      for (size_t i = 0; i < reds; i++) o << " r" << i << " = " << combine(r.reductions[i].op, rk[i], "r" + S(i), "W" + S(i) + "[k]") << ";";
      o << " }\n";
      for (size_t i = 0; i < reds; i++) {
        string a = "    R[wg.x * " + S(2 * reds) + "u + " + S(2 * i);
        if (rk[i] == 'd') o << "    let w" << i << "r = " << (exact('d') ? "r" + S(i) : "s_store(r" + S(i) + ")") << ";\n" << a << "u] = w" << i << "r.x;\n" << a + "u + 1u] = w" << i << "r.y;\n";
        else o << a << "u] = bitcast<u32>(r" << i << ");\n";
      }
      o << "  }\n";
    }
    o << "}\n";
    return o.str();
  }
};

// ---- the processor's calls of the library

struct Module {
  ModuleOp mod;
  bool single;
  int texts = 0;
  Value i32(OpBuilder &b, Location l, int n) { return arith::ConstantIntOp::create(b, l, n, 32); }
  Value i32(OpBuilder &b, Location l, Value v) { return v.getType().isInteger(32) ? v : fir::ConvertOp::create(b, l, b.getI32Type(), v).getResult(); }
  Value call(OpBuilder &b, Location l, StringRef name, ArrayRef<Value> args, bool answers = false) {
    SmallVector<Type> ts;
    SmallVector<Value> as;
    auto place = fir::ReferenceType::get(b.getI8Type());
    for (Value a : args) { if (!a.getType().isInteger(32) && a.getType() != place) a = fir::ConvertOp::create(b, l, place, a); as.push_back(a); ts.push_back(a.getType()); }
    SmallVector<Type> rs;
    if (answers) rs.push_back(b.getI32Type());
    auto f = mod.lookupSymbol<func::FuncOp>(name);
    if (!f) { OpBuilder m(mod.getBodyRegion()); f = func::FuncOp::create(m, l, name, FunctionType::get(mod.getContext(), ts, rs)); f.setPrivate(); }
    auto c = fir::CallOp::create(b, l, f, as);
    return answers ? c.getResult(0) : Value();
  }
  /** `t` as a constant of the program's; its address. */
  Value text(OpBuilder &b, Location l, const string &t) {
    auto ty = fir::CharacterType::get(mod.getContext(), 1, t.size() + 1);
    OpBuilder m(mod.getBodyRegion());
    string name = "ossys.offload." + S(texts++);
    auto g = fir::GlobalOp::create(m, l, name, /*isConstant=*/true, /*isTarget=*/false, ty, m.getStringAttr("internal"));
    Block *k = m.createBlock(&g.getRegion());
    m.setInsertionPointToStart(k);
    string z = t + '\0';
    auto lit = fir::StringLitOp::create(m, l, ty, StringRef(z), std::optional<int64_t>(z.size()));
    fir::HasValueOp::create(m, l, lit);
    return fir::AddrOfOp::create(b, l, fir::ReferenceType::get(ty), SymbolRefAttr::get(mod.getContext(), name));
  }
  /** One array: its dimensions (the part wanted, the whole, the step in bytes or 0 where it lies in one piece), its beginning, the size of an element. */
  void array(OpBuilder &b, Location l, Array &a, int flags) {
    Value v = a.var;
    Operation *o = v.getDefiningOp() ? v.getDefiningOp() : mod.getOperation();
    if (fir::isa_ref_type(v.getType()) && fir::isa_box_type(fir::unwrapRefType(v.getType()))) v = fir::LoadOp::create(b, l, v);
    Type e = elementOf(v.getType());
    SmallVector<std::array<Value, 2>> dims; // the extent, the step
    Value base = v, none = i32(b, l, 0);
    // (An array of explicit shape is known by the name it was declared with.)
    if (fir::isa_box_type(v.getType())) {
      auto s = arrayOf(v.getType());
      if (!s) refuse(o, "an array it cannot find (" + a.name + ")");
      for (unsigned i = 0; i < s.getDimension(); i++) {
        auto d = fir::BoxDimsOp::create(b, l, b.getIndexType(), b.getIndexType(), b.getIndexType(), v, arith::ConstantIndexOp::create(b, l, i));
        dims.push_back({i32(b, l, d.getResult(1)), i32(b, l, d.getResult(2))});
      }
      base = fir::BoxAddrOp::create(b, l, v);
    } else {
      auto s = arrayOf(v.getType());
      Value shape = shapeFor(v);
      if (shape) {
        if (auto x = shape.getDefiningOp<fir::ShapeOp>()) for (Value n : x.getExtents()) dims.push_back({i32(b, l, n), none});
        else if (auto x = shape.getDefiningOp<fir::ShapeShiftOp>()) for (size_t i = 1; i < x.getPairs().size(); i += 2) dims.push_back({i32(b, l, x.getPairs()[i]), none});
        else if (!s.hasDynamicExtents()) shape = {};
        else refuse(o, "an array whose size cannot be told (" + a.name + ")");
      }
      if (!shape) { if (s.hasDynamicExtents()) refuse(o, "an array whose size cannot be told (" + a.name + ")"); for (auto n : s.getShape()) dims.push_back({i32(b, l, n), none}); }
      // (An assumed-size array, a(*), has -1 for its last extent: a clause that names a part of it will do.)
      if (Operation *d = dims.back()[0].getDefiningOp(); d && d->getNumOperands()) if (Operation *c = d->getOperand(0).getDefiningOp(); c && isa<fir::AssumedSizeExtentOp>(c) && !(a.clause && a.section.size() == dims.size())) refuse(o, "an array whose size cannot be told (" + a.name + "(*))");
    }
    if (bytes(e, o) % 4) refuse(o, "numbers of 8 or 16 bits, or a logical that is not of 32 (" + a.name + ")");
    Value last = i32(b, l, 1);
    for (size_t i = 0; i < dims.size(); i++) {
      bool part = a.section.size() == dims.size();
      Value lo = part ? i32(b, l, a.section[i][0]) : none, hi = part ? i32(b, l, a.section[i][1]) : arith::SubIOp::create(b, l, dims[i][0], last).getResult();
      call(b, l, "ossys_offload_dimension", {lo, hi, dims[i][0], dims[i][1]});
    }
    call(b, l, "ossys_offload_array", {i32(b, l, flags | (isa<FloatType>(e) ? 32 : 0)), base, i32(b, l, bytes(e, o)), text(b, l, a.name)});
  }
  static Value shapeFor(Value v) {
    if (auto d = v.getDefiningOp<fir::DeclareOp>(); d && d.getShape()) return d.getShape();
    for (Operation *u : v.getUsers()) if (auto d = dyn_cast<fir::DeclareOp>(u); d && d.getMemref() == v && d.getShape()) return d.getShape();
    return {};
  }

  /** A region: both versions, and the choice. */
  void region(Marked &r, Strings &notes) {
    r.lower();
    string wgsl[2];
    bool f64 = false;
    std::vector<Value> scalars;
    for (int tries = 0;; tries++) {
      Shader s(r, Exact);
      size_t known = r.arrays.size();
      wgsl[0] = s.write();
      if (s.again || r.arrays.size() != known) { if (tries > 40) refuse(r.nest[0], "too much for it"); continue; }
      f64 = s.f64;
      scalars = s.scalars;
      wgsl[0] += needs(wgsl[0], s, false);
      break;
    }
    if (f64) {
      Shader s(r, Single);
      s.scalars = scalars; // (in the same order)
      wgsl[1] = s.write();
      scalars = s.scalars;
      wgsl[1] += needs(wgsl[1], s, true);
    }
    for (auto &a : r.arrays) if (a.written && a.clause && (a.flags & TO) && !(a.flags & (FROM | PRESENT))) notes.push_back(r.at + ": note: " + a.name + " is set on the card, and its clause does not bring it back");
    auto nest = r.nest[0];
    OpBuilder b(nest);
    auto l = r.loc;
    std::ostringstream d;
    // The description: a line of counts, then lines of names, then the shaders (ossys_offload.c, struct region).
    d << r.nest.size() << " " << r.arrays.size() << " " << scalars.size() << " " << r.reductions.size() << " " << f64 << " " << single << "\n" << r.at << "\n" << r.name << "\n";
    for (auto &x : r.reductions) d << x.op << " " << kindOf(fir::unwrapRefType(x.var.getType()), nest) << "\n";
    d << '\0' << wgsl[0] << '\0' << wgsl[1];
    Value about = text(b, l, d.str());
    Value cond = r.cond ? (r.cond.getType().isInteger(1) ? r.cond : fir::ConvertOp::create(b, l, b.getI1Type(), r.cond).getResult()) : Value();
    Value begun = call(b, l, "ossys_offload_begin", {about, cond ? arith::ExtUIOp::create(b, l, b.getI32Type(), cond).getResult() : i32(b, l, 1)}, true);
    Value nought = i32(b, l, 0);
    Value card = arith::CmpIOp::create(b, l, arith::CmpIPredicate::ne, begun, nought);
    auto sent = fir::IfOp::create(b, l, TypeRange{b.getI32Type()}, card, /*withElse=*/true);
    {
      OpBuilder c = OpBuilder::atBlockBegin(&sent.getThenRegion().front());
      for (auto x : r.nest) call(c, l, "ossys_offload_loop", {i32(c, l, x.getLowerBound()), i32(c, l, x.getUpperBound()), i32(c, l, x.getStep())});
      for (auto &a : r.arrays) array(c, l, a, a.flags | (a.written ? 0 : 16));
      for (Value v : scalars) {
        if (v.getType().isInteger(32) || v.getType().isIndex()) { call(c, l, "ossys_offload_integer", {i32(c, l, v)}); continue; }
        if (v.getType().isInteger(1)) { call(c, l, "ossys_offload_integer", {arith::ExtUIOp::create(c, l, c.getI32Type(), v)}); continue; }
        OpBuilder e = OpBuilder::atBlockBegin(r.allocas);
        Value p = fir::AllocaOp::create(e, l, v.getType());
        fir::StoreOp::create(c, l, v, p);
        call(c, l, "ossys_offload_number", {p, i32(c, l, bytes(v.getType(), nest))});
      }
      for (auto &x : r.reductions) call(c, l, "ossys_offload_reduction", {x.var});
      fir::ResultOp::create(c, l, call(c, l, "ossys_offload_run", {}, true));
      OpBuilder z = OpBuilder::atBlockBegin(&sent.getElseRegion().front());
      fir::ResultOp::create(z, l, i32(z, l, 0));
    }
    Value rest = arith::CmpIOp::create(b, l, arith::CmpIPredicate::eq, sent.getResult(0), nought);
    auto here = fir::IfOp::create(b, l, TypeRange{}, rest, /*withElse=*/false);
    nest->moveBefore(here.getThenRegion().front().getTerminator());
    b.setInsertionPointAfter(here);
    call(b, l, "ossys_offload_end", {about});
    // (The same arithmetic as the shader's: 32-bit functions worked in 64, and pow by a function of the library's, as the
    // compiler puts others in its place for some constants, whose last digit differs.)
    nest->walk([&](Operation *o) {
      string n = opName(o);
      bool power = n == "math.powf";
      if (!power && n != "math.exp" && n != "math.log" && n != "math.sin" && n != "math.cos") return;
      Type t = o->getResult(0).getType();
      if (!power && t.isF64()) return;
      OpBuilder p(o);
      Type d = p.getF64Type();
      SmallVector<Value> args;
      for (Value v : o->getOperands()) args.push_back(t.isF64() ? v : fir::ConvertOp::create(p, o->getLoc(), d, v).getResult());
      Value to;
      if (power) {
        auto f = mod.lookupSymbol<func::FuncOp>("ossys_offload_pow");
        if (!f) { OpBuilder m(mod.getBodyRegion()); f = func::FuncOp::create(m, l, "ossys_offload_pow", FunctionType::get(mod.getContext(), {d, d}, {d})); f.setPrivate(); }
        to = fir::CallOp::create(p, o->getLoc(), f, args).getResult(0);
      } else to = p.create(o->getLoc(), o->getName().getIdentifier(), args, TypeRange{d})->getResult(0);
      o->getResult(0).replaceAllUsesWith(t.isF64() ? to : fir::ConvertOp::create(p, o->getLoc(), t, to).getResult());
      o->erase();
    });
    nest->walk([&](Operation *o) { o->removeAttr("ossys.atomic"); });
  }
  /** Which parts of the library's WGSL the shader calls: a last line the library reads. */
  static string needs(const string &t, Shader &s, bool single) {
    string n = "//";
    if (s.f64 || s.f64Library) n += " f64";
    if (single) n += " single";
    if (s.powi) n += " powi";
    for (const char *f : {"exp", "log", "pow", "sin", "cos"}) if (t.find(string("d_") + f + "(") != string::npos) n += string(" ") + (f[0] == 's' || f[0] == 'c' ? "trig" : f);
    return n + "\n";
  }

  /** Data kept on the card between regions. */
  void data(Operation *o) {
    std::vector<Array> as;
    Value cond;
    DataKind kind = ENTER_REGION;
    auto l = o->getLoc();
    if (auto x = dyn_cast<omp::TargetDataOp>(o)) { if (x.getDevice() || x.getUseDeviceAddrVars().size() || x.getUseDevicePtrVars().size() || x.getMapIterated().size()) refuse(o, "the clause device, use_device_ptr or use_device_addr"); cond = x.getIfExpr(); Marked::data(x.getMapVars(), as); }
    auto standing = [&](auto x, DataKind k) { if (x.getDevice() || x.getMapIterated().size()) refuse(o, "the clause device or iterator"); kind = k; cond = x.getIfExpr(); Marked::data(x.getMapVars(), as); };
    if (auto x = dyn_cast<omp::TargetEnterDataOp>(o)) standing(x, ENTER);
    if (auto x = dyn_cast<omp::TargetExitDataOp>(o)) standing(x, EXIT);
    if (auto x = dyn_cast<omp::TargetUpdateOp>(o)) standing(x, UPDATE);
    auto a = [&](auto x, DataKind k) { kind = k; cond = x.getIfCond(); Marked::data(x.getDataClauseOperands(), as); };
    if (auto x = dyn_cast<acc::DataOp>(o)) a(x, ENTER_REGION);
    if (auto x = dyn_cast<acc::EnterDataOp>(o)) a(x, ENTER);
    if (auto x = dyn_cast<acc::ExitDataOp>(o)) { a(x, EXIT); if (x.getFinalize()) for (auto &y : as) y.flags |= DELETE; }
    if (auto x = dyn_cast<acc::UpdateOp>(o)) a(x, UPDATE);
    OpBuilder b(o);
    if (cond && !cond.getType().isInteger(1)) cond = fir::ConvertOp::create(b, l, b.getI1Type(), cond);
    Value on = call(b, l, "ossys_offload_data", {i32(b, l, kind), cond ? arith::ExtUIOp::create(b, l, b.getI32Type(), cond).getResult() : i32(b, l, 1), text(b, l, where(l))}, true);
    auto sent = fir::IfOp::create(b, l, TypeRange{}, arith::CmpIOp::create(b, l, arith::CmpIPredicate::ne, on, i32(b, l, 0)), false);
    OpBuilder c(sent.getThenRegion().front().getTerminator());
    for (auto &x : as) array(c, l, x, x.flags);
    call(c, l, "ossys_offload_data_go", {});
    if (kind == ENTER_REGION) {
      Block &body = o->getRegion(0).front();
      if (!o->getRegion(0).hasOneBlock()) refuse(o, "a data region with exit, return, go to or do while in it");
      if (body.mightHaveTerminator()) body.getTerminator()->erase();
      o->getBlock()->getOperations().splice(Block::iterator(o), body.getOperations());
      call(b, l, "ossys_offload_data_end", {});
    }
    for (Value v : o->getOperands()) if (Operation *d = v.getDefiningOp(); d && isa<ACC_DATA_ENTRY_OPS>(d)) v.replaceAllUsesExcept(acc::getVar(d), o);
    o->erase();
  }

  /** What is left of the clauses goes; a directive that nothing took is refused. */
  void clear() {
    std::vector<Operation *> gone;
    mod->walk([&](Operation *o) { if (isa<ACC_DATA_EXIT_OPS>(o) || isa<acc::WaitOp>(o)) gone.push_back(o); });
    for (auto *o : gone) o->erase();
    for (bool more = true; more;) {
      more = false;
      gone.clear();
      mod->walk([&](Operation *o) { if ((isa<ACC_DATA_ENTRY_OPS>(o) || isa<acc::DataBoundsOp, omp::MapInfoOp, omp::MapBoundsOp>(o)) && o->use_empty()) gone.push_back(o); });
      for (auto *o : gone) { o->erase(); more = true; }
    }
    gone.clear();
    mod->walk<WalkOrder::PreOrder>([&](Operation *o) {
      if (isa<acc::PrivateRecipeOp, acc::FirstprivateRecipeOp, acc::ReductionRecipeOp>(o)) { gone.push_back(o); return WalkResult::skip(); }
      StringRef d = o->getDialect() ? o->getDialect()->getNamespace() : "";
      if (d == "acc" || opName(o).find("omp.target") == 0 || isa<omp::MapInfoOp>(o)) refuse(o, "the directive " + opName(o));
      return WalkResult::advance();
    });
    for (auto *o : gone) o->erase();
  }
};

static int run(const Strings &args) {
  std::vector<char *> v;
  for (auto &a : args) v.push_back(const_cast<char *>(a.c_str()));
  v.push_back(nullptr);
  extern char **environ;
  pid_t pid;
  if (int e = posix_spawn(&pid, v[0], nullptr, nullptr, v.data(), environ)) { fprintf(stderr, "flang-offload: %s: %s\n", v[0], strerror(e)); return 1; }
  int status;
  while (waitpid(pid, &status, 0) < 0) if (errno != EINTR) return 1;
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + WTERMSIG(status);
}

static int pass(const string &in, const string &out, bool single, bool &any) {
  // (Only what flang's FIR holds: all it registers for itself would make this program three times the size.)
  DialectRegistry reg;
  reg.insert<fir::FIROpsDialect, omp::OpenMPDialect, acc::OpenACCDialect, func::FuncDialect, arith::ArithDialect, math::MathDialect, cf::ControlFlowDialect, DLTIDialect, LLVM::LLVMDialect>();
  fir::acc::registerOpenACCExtensions(reg);
  MLIRContext ctx(reg);
  ctx.loadAllAvailableDialects();
  llvm::SourceMgr sm;
  auto mod = parseSourceFile<ModuleOp>(in, &ctx);
  if (!mod) { llvm::errs() << "flang-offload: flang's FIR cannot be read\n"; return 1; }
  Module m{*mod, single};
  std::vector<Operation *> todo, data;
  mod->walk([&](Operation *o) {
    if (isa<omp::TargetOp, acc::ParallelOp, acc::KernelsOp, acc::SerialOp>(o)) todo.push_back(o);
    if (isa<omp::TargetDataOp, omp::TargetEnterDataOp, omp::TargetExitDataOp, omp::TargetUpdateOp, acc::DataOp, acc::EnterDataOp, acc::ExitDataOp, acc::UpdateOp>(o)) data.push_back(o);
  });
  any = !todo.empty() || !data.empty();
  int bad = 0;
  Strings notes;
  auto say = [&](Refused &q, Location at) {
    bad++;
    string a = where(q.loc), region = where(at);
    llvm::errs() << (a == "?" ? region : a) << ": error: this cannot go to the graphics card: " << q.why << (a != region && a != "?" ? " (in the region at " + region + ")" : "") << "\n";
  };
  // (A refusal leaves a region half done: it is not looked at again, and nothing is written.)
  for (Operation *o : todo) { Location l = o->getLoc(); try { Marked r(o); m.region(r, notes); } catch (Refused &q) { say(q, l); } }
  if (!bad) for (Operation *o : data) { Location l = o->getLoc(); try { m.data(o); } catch (Refused &q) { say(q, l); } }
  if (!bad) try { m.clear(); } catch (Refused &q) { say(q, q.loc); }
  if (bad) return 1;
  for (auto &n : notes) llvm::errs() << n << "\n";
  if (failed(verify(*mod))) { llvm::errs() << "flang-offload: what it made does not hold together (a fault of its own)\n"; return 1; }
  std::error_code ec;
  llvm::raw_fd_ostream os(out, ec);
  mod->print(os, OpPrintingFlags().printGenericOpForm().enableDebugInfo());
  return 0;
}

int main(int argc, char **argv) {
  // flang-offload <flang> -fc1 ... -o out.o -x f95 in.f90, as flang's driver wrote it, with the mark among it.
  // flang-offload --pass in.mlir out.mlir [single]: the middle step alone.
  bool any = false;
  if (argc > 3 && !strcmp(argv[1], "--pass")) return pass(argv[2], argv[3], argc > 4, any);
  Strings args;
  bool single = false, directives = false, code = false;
  auto makes = [](const string &a) { return a == "-emit-obj" || a == "-S" || a == "-emit-llvm" || a == "-emit-llvm-bc"; };
  string out;
  int source = -1;
  for (int i = 1; i < argc; i++) {
    string a = argv[i];
    if (a == "-ossys-offload") continue;
    if (a == "-ossys-offload-single") { single = true; continue; }
    if (a == "-fopenmp" || a == "-fopenacc") directives = true;
    if (makes(a)) code = true;
    if (a == "-o" && i + 1 < argc) out = argv[i + 1];
    args.push_back(a);
  }
  if (args.size() < 3) { fprintf(stderr, "flang-offload: started by flang -foffload=webgpu\n"); return 2; }
  if (!code) return run(args); // (-E, -fsyntax-only and the like are as without it)
  if (!directives) { fprintf(stderr, "error: -foffload=webgpu needs -fopenmp or -fopenacc, to say whose directives are meant\n"); return 1; }
  source = args.size() - 1; // (the driver puts the one input last)
  string beside = out.empty() || out == "-" ? "/tmp/offload-" + S(getpid()) : out, from = beside + ".offload.mlir", to = beside + ".offloaded.mlir";
  Strings one, two;
  for (size_t i = 0; i < args.size(); i++) {
    if (args[i] == "-o") { one.insert(one.end(), {"-o", from}); two.insert(two.end(), {"-o", out}); i++; continue; }
    if ((int)i == source) { one.push_back(args[i]); two.insert(two.end(), {"-x", "mlir", to}); continue; }
    if (args[i] == "-x" && i + 1 < args.size()) { one.insert(one.end(), {"-x", args[i + 1]}); i++; continue; }
    one.push_back(makes(args[i]) ? "-emit-fir" : args[i]);
    if (args[i] != "-fopenacc") two.push_back(args[i]);
  }
  one.insert(one.end() - 1, "-O2"); // (at -O0 whole-array expressions are calls, not loops)
  if (out.empty()) one.insert(one.end() - 1, {"-o", from});
  for (const char *a : {"-mmlir", "--mlir-print-op-generic", "-mmlir", "--mlir-print-debuginfo"}) one.insert(one.end() - 1, a);
  int bad = run(one);
  if (!bad) bad = pass(from, to, single, any);
  if (!bad) bad = run(two);
  if (!getenv("OSSYS_OFFLOAD_KEEP")) { // (for whoever works on this program: both forms are left beside the object)
    unlink(from.c_str());
    unlink(to.c_str());
  }
  if (bad && !out.empty() && out != "-") unlink(out.c_str());
  return bad;
}
