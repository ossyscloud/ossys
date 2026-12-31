// IEEE binary64 on pairs of u32 (x the low word, y the high), by integers only: round to nearest even, subnormals,
// infinities and signed zeros kept; every NaN comes out as the one quiet NaN. The answers are the processor's bit for bit.
const D_NAN = vec2u(0u, 0x7ff80000u);
fn d_isnan(a: vec2u) -> bool { let h = a.y & 0x7fffffffu; return h > 0x7ff00000u || (h == 0x7ff00000u && a.x != 0u); }
fn d_neg(a: vec2u) -> vec2u { return vec2u(a.x, a.y ^ 0x80000000u); }
fn d_abs(a: vec2u) -> vec2u { return vec2u(a.x, a.y & 0x7fffffffu); }
fn w_add(a: vec2u, b: vec2u) -> vec2u { let l = a.x + b.x; return vec2u(l, a.y + b.y + select(0u, 1u, l < a.x)); }
fn w_sub(a: vec2u, b: vec2u) -> vec2u { return vec2u(a.x - b.x, a.y - b.y - select(0u, 1u, a.x < b.x)); }
fn w_shl(a: vec2u, n: u32) -> vec2u { // 0 <= n < 64
  if (n == 0u) { return a; }
  if (n >= 32u) { return vec2u(0u, a.x << (n - 32u)); }
  return vec2u(a.x << n, (a.y << n) | (a.x >> (32u - n)));
}
fn w_shr_jam(a: vec2u, n: u32) -> vec2u { // what is shifted out is kept as the lowest bit
  if (n == 0u) { return a; }
  if (n < 32u) { return vec2u((a.x >> n) | (a.y << (32u - n)) | select(0u, 1u, (a.x << (32u - n)) != 0u), a.y >> n); }
  if (n == 32u) { return vec2u(a.y | select(0u, 1u, a.x != 0u), 0u); }
  if (n < 64u) { return vec2u((a.y >> (n - 32u)) | select(0u, 1u, ((a.y << (64u - n)) | a.x) != 0u), 0u); }
  return vec2u(select(0u, 1u, (a.x | a.y) != 0u), 0u);
}
fn w_clz(a: vec2u) -> u32 { return select(countLeadingZeros(a.y), 32u + countLeadingZeros(a.x), a.y == 0u); }
fn w_mul32(a: u32, b: u32) -> vec2u {
  let al = a & 0xffffu; let ah = a >> 16u; let bl = b & 0xffffu; let bh = b >> 16u;
  let ll = al * bl; let m1 = ah * bl + (ll >> 16u); let m2 = al * bh + (m1 & 0xffffu);
  return vec2u((m2 << 16u) | (ll & 0xffffu), ah * bh + (m1 >> 16u) + (m2 >> 16u));
}
// m has its leading bit at 63 (or, for a number below the normal ones, lower) and stands for m * 2^(e-1023-63); e may be out of range.
fn d_pack(s: u32, e0: i32, m0: vec2u) -> vec2u {
  var m = m0; var e = e0;
  if (e >= 2047) { return vec2u(0u, s | 0x7ff00000u); }
  if (e <= 0) { m = w_shr_jam(m, u32(min(1 - e, 64))); e = 0; }
  let r = m.x & 0x7ffu;
  var lo = (m.x >> 11u) | (m.y << 21u);
  var hi = m.y >> 11u;
  if (e > 0) { hi = (hi & 0xfffffu) | (u32(e) << 20u); }
  if (r > 0x400u || (r == 0x400u && (lo & 1u) != 0u)) { lo += 1u; if (lo == 0u) { hi += 1u; } }
  return vec2u(lo, s | hi);
}
fn d_add(a: vec2u, b: vec2u) -> vec2u {
  var x = a; var y = b;
  let ha = a.y & 0x7fffffffu; let hb = b.y & 0x7fffffffu;
  if (hb > ha || (hb == ha && b.x > a.x)) { x = b; y = a; }
  let s = x.y & 0x80000000u;
  let fx = (x.y >> 20u) & 0x7ffu; let fy = (y.y >> 20u) & 0x7ffu;
  let sub = ((x.y ^ y.y) >> 31u) != 0u;
  if (fx == 0x7ffu) {
    if (d_isnan(x) || (fy == 0x7ffu && sub)) { return D_NAN; }
    return x;
  }
  var e = i32(max(fx, 1u));
  var mx = vec2u(x.x << 10u, (((x.y & 0xfffffu) | select(0u, 0x100000u, fx != 0u)) << 10u) | (x.x >> 22u));
  var my = vec2u(y.x << 10u, (((y.y & 0xfffffu) | select(0u, 0x100000u, fy != 0u)) << 10u) | (y.x >> 22u));
  my = w_shr_jam(my, u32(e - i32(max(fy, 1u))));
  if (!sub) { mx = w_add(mx, my); }
  else { mx = w_sub(mx, my); if ((mx.x | mx.y) == 0u) { return vec2u(0u); } }
  // The leading bit was at 62: bring it to 63.
  let n = min(w_clz(mx), u32(e));
  mx = w_shl(mx, n);
  e = e + 1 - i32(n);
  if (mx.y < 0x80000000u) { // below the normal numbers: exact
    return vec2u((mx.x >> 11u) | (mx.y << 21u), s | (mx.y >> 11u)) ;
  }
  return d_pack(s, e, mx);
}
fn d_sub(a: vec2u, b: vec2u) -> vec2u { return d_add(a, d_neg(b)); }
struct DU { m: vec2u, e: i32 }
fn d_norm(a: vec2u) -> DU { // finite and not zero: the leading bit at 63
  let f = (a.y >> 20u) & 0x7ffu;
  if (f != 0u) { return DU(vec2u(a.x << 11u, 0x80000000u | (a.y << 11u) | (a.x >> 21u)), i32(f)); }
  let m = vec2u(a.x, a.y & 0xfffffu); let n = w_clz(m);
  return DU(w_shl(m, n), 12 - i32(n));
}
fn d_mul(a: vec2u, b: vec2u) -> vec2u {
  let s = (a.y ^ b.y) & 0x80000000u;
  let ha = a.y & 0x7fffffffu; let hb = b.y & 0x7fffffffu;
  let za = (ha | a.x) == 0u; let zb = (hb | b.x) == 0u;
  if (ha >= 0x7ff00000u || hb >= 0x7ff00000u) {
    if (d_isnan(a) || d_isnan(b) || za || zb) { return D_NAN; }
    return vec2u(0u, s | 0x7ff00000u);
  }
  if (za || zb) { return vec2u(0u, s); }
  let p = d_norm(a); let q = d_norm(b);
  let ll = w_mul32(p.m.x, q.m.x); let lh = w_mul32(p.m.x, q.m.y); let hl = w_mul32(p.m.y, q.m.x); let hh = w_mul32(p.m.y, q.m.y);
  let mid = w_add(vec2u(ll.y, 0u), vec2u(lh.x, 0u));
  let mid2 = w_add(mid, vec2u(hl.x, 0u));
  var top = w_add(hh, vec2u(lh.y, 0u)); top = w_add(top, vec2u(hl.y, 0u)); top = w_add(top, vec2u(mid2.y, 0u));
  var low = mid2.x; let sticky = ll.x != 0u;
  var e = p.e + q.e - 1022;
  if (top.y < 0x80000000u) { top = vec2u((top.x << 1u) | (low >> 31u), (top.y << 1u) | (top.x >> 31u)); low = low << 1u; e -= 1; }
  top.x |= select(0u, 1u, low != 0u || sticky);
  return d_pack(s, e, top);
}
fn d_div(a: vec2u, b: vec2u) -> vec2u {
  let s = (a.y ^ b.y) & 0x80000000u;
  let ha = a.y & 0x7fffffffu; let hb = b.y & 0x7fffffffu;
  let za = (ha | a.x) == 0u; let zb = (hb | b.x) == 0u;
  if (d_isnan(a) || d_isnan(b)) { return D_NAN; }
  if (ha == 0x7ff00000u) { if (hb == 0x7ff00000u) { return D_NAN; } return vec2u(0u, s | 0x7ff00000u); }
  if (hb == 0x7ff00000u) { return vec2u(0u, s); }
  if (zb) { if (za) { return D_NAN; } return vec2u(0u, s | 0x7ff00000u); }
  if (za) { return vec2u(0u, s); }
  let p = d_norm(a); let q = d_norm(b);
  var e = p.e - q.e + 1023;
  // r < d always: long division, sixteen bits of the quotient at a time.
  var r = p.m; let d = q.m; var ro = 0u; // ro: the remainder's 65th bit
  if (r.y > d.y || (r.y == d.y && r.x >= d.x)) { r = vec2u((r.x >> 1u) | (r.y << 31u), r.y >> 1u); } else { e -= 1; }
  // (p's last bit is zero: d_norm leaves eleven of them.)
  var quo = vec2u(0u);
  let dt = d.y >> 16u;
  for (var i = 0u; i < 4u; i++) {
    var qh = min(r.y / dt, 0xffffu);
    // t = qh * d, 80 bits; r' = r * 2^16 - t
    let t0 = w_mul32(qh, d.x); let t1 = w_mul32(qh, d.y); let tm = w_add(t1, vec2u(t0.y, 0u));
    var r0 = r.x << 16u; var r1 = (r.y << 16u) | (r.x >> 16u); var r2 = r.y >> 16u;
    let b0 = select(0u, 1u, r0 < t0.x); r0 -= t0.x;
    let y1 = tm.x + b0; let c1 = select(0u, 1u, y1 < b0); let b1 = select(0u, 1u, r1 < y1) + c1; r1 -= y1;
    r2 = r2 - tm.y - b1;
    for (var k = 0u; k < 3u; k++) {
      if (r2 == 0u) { break; }
      qh -= 1u; let l = r0 + d.x; let c = select(0u, 1u, l < r0); let h = r1 + d.y; let h2 = h + c; let cc = select(0u, 1u, h < r1) + select(0u, 1u, h2 < h);
      r0 = l; r1 = h2; r2 += cc;
    }
    r = vec2u(r0, r1);
    quo = vec2u((quo.x << 16u) | qh, (quo.y << 16u) | (quo.x >> 16u));
  }
  if (quo.y < 0x80000000u) { // (one bit short: the next bit, from the remainder)
    let r3 = vec2u(r.x << 1u, (r.y << 1u) | (r.x >> 31u)); let over = (r.y >> 31u) != 0u;
    let ge = over || r3.y > d.y || (r3.y == d.y && r3.x >= d.x);
    if (ge) { r = w_sub(r3, d); } else { r = r3; }
    quo = vec2u((quo.x << 1u) | select(0u, 1u, ge), (quo.y << 1u) | (quo.x >> 31u)); e -= 1;
  }
  quo.x |= select(0u, 1u, (r.x | r.y) != 0u);
  return d_pack(s, e, quo);
}
fn d_sqrt(a: vec2u) -> vec2u {
  if (((a.y & 0x7fffffffu) | a.x) == 0u) { return a; }
  if (d_isnan(a) || (a.y >> 31u) != 0u) { return D_NAN; }
  if (a.y == 0x7ff00000u) { return a; }
  let p = d_norm(a);
  var x = p.m; var e = p.e;
  // sqrt(m * 2^k), k even: bit by bit, 55 bits and whether anything is left.
  if ((e & 1) != 0) { x = vec2u((x.x >> 1u) | (x.y << 31u), x.y >> 1u); e += 1; } // (the last bit is zero)
  e = (e - 1024) / 2 + 1023;
  // rem and root grow two bits and one bit a step.
  var rem = vec2u(0u); var root = vec2u(0u);
  for (var i = 0u; i < 55u; i++) {
    rem = vec2u((rem.x << 2u) | (x.y >> 30u), (rem.y << 2u) | (rem.x >> 30u));
    x = vec2u(x.x << 2u, (x.y << 2u) | (x.x >> 30u));
    root = vec2u(root.x << 1u, (root.y << 1u) | (root.x >> 31u));
    let t = vec2u((root.x << 1u) | 1u, (root.y << 1u) | (root.x >> 31u));
    if (rem.y > t.y || (rem.y == t.y && rem.x >= t.x)) { rem = w_sub(rem, t); root.x |= 1u; }
  }
  var m = w_shl(root, 9u);
  m.x |= select(0u, 1u, (rem.x | rem.y) != 0u);
  return d_pack(0u, e, m);
}
fn d_eq(a: vec2u, b: vec2u) -> bool { if (d_isnan(a) || d_isnan(b)) { return false; } return all(a == b) || (((a.y | b.y) & 0x7fffffffu) | a.x | b.x) == 0u; }
fn d_lt(a: vec2u, b: vec2u) -> bool {
  if (d_isnan(a) || d_isnan(b) || (((a.y | b.y) & 0x7fffffffu) | a.x | b.x) == 0u) { return false; }
  let sa = a.y >> 31u; let sb = b.y >> 31u;
  if (sa != sb) { return sa == 1u; }
  let l = a.y < b.y || (a.y == b.y && a.x < b.x);
  return select(l, !l && !all(a == b), sa == 1u);
}
fn d_le(a: vec2u, b: vec2u) -> bool { return d_lt(a, b) || d_eq(a, b); }
fn d_max(a: vec2u, b: vec2u) -> vec2u { if (d_isnan(b)) { return a; } return select(b, a, d_lt(b, a)); }
fn d_min(a: vec2u, b: vec2u) -> vec2u { if (d_isnan(b)) { return a; } return select(b, a, d_lt(a, b)); }
fn d_from_u32(a: u32) -> vec2u {
  if (a == 0u) { return vec2u(0u); }
  let n = countLeadingZeros(a); let m = a << n;
  return vec2u(m << 21u, ((1054u - n) << 20u) | ((m >> 11u) & 0xfffffu));
}
fn d_from_i32(a: i32) -> vec2u { if (a < 0) { return d_neg(d_from_u32(0u - u32(a))); } return d_from_u32(u32(a)); }
fn d_to_i32(a: vec2u) -> i32 {
  let e = i32((a.y >> 20u) & 0x7ffu) - 1023;
  if (e < 0) { return 0; }
  if (d_isnan(a)) { return 0; }
  if (e > 30) { return select(2147483647, -2147483647 - 1, (a.y >> 31u) != 0u); }
  let m = 0x80000000u | (a.y << 11u) | (a.x >> 21u); let v = i32(m >> u32(31 - e));
  return select(v, -v, (a.y >> 31u) != 0u);
}
fn d_from_f32(f: f32) -> vec2u { return d_from_bits32(bitcast<u32>(f)); }
fn d_from_bits32(b: u32) -> vec2u {
  let s = b & 0x80000000u; let e = (b >> 23u) & 255u; var m = b & 0x7fffffu;
  if (e == 255u) { if (m != 0u) { return D_NAN; } return vec2u(0u, s | 0x7ff00000u); }
  if (e == 0u) {
    if (m == 0u) { return vec2u(0u, s); }
    let n = countLeadingZeros(m) - 8u; m = (m << n) & 0x7fffffu;
    return vec2u(m << 29u, s | ((897u - n) << 20u) | (m >> 3u));
  }
  return vec2u(m << 29u, s | ((e + 896u) << 20u) | (m >> 3u));
}
fn d_to_bits32(a: vec2u) -> u32 { // rounded to nearest even
  let s = a.y & 0x80000000u; let e = i32((a.y >> 20u) & 0x7ffu) - 896;
  if (e == 2047 - 896) { return s | select(0x7f800000u, 0x7fc00000u, d_isnan(a)); }
  if (e >= 255) { return s | 0x7f800000u; }
  var m = ((a.y & 0xfffffu) << 10u) | (a.x >> 22u) | select(0u, 1u, (a.x << 10u) != 0u); // 30 bits: 23 and seven under
  if (e <= 0) {
    if (e < -24) { return s; }
    m |= 0x40000000u; let n = u32(1 - e); m = (m >> n) | select(0u, 1u, (m << (32u - n)) != 0u);
    let r = m & 127u; var v = m >> 7u; if (r > 64u || (r == 64u && (v & 1u) != 0u)) { v += 1u; }
    return s | v;
  }
  let r = m & 127u; var v = (u32(e) << 23u) | (m >> 7u); if (r > 64u || (r == 64u && (v & 1u) != 0u)) { v += 1u; }
  return s | v;
}
fn d_to_f32(a: vec2u) -> f32 { return bitcast<f32>(d_to_bits32(a)); }
fn d_copysign(a: vec2u, b: vec2u) -> vec2u { return vec2u(a.x, (a.y & 0x7fffffffu) | (b.y & 0x80000000u)); }
fn d_trunc(a: vec2u) -> vec2u {
  let e = (a.y >> 20u) & 0x7ffu;
  if (e < 1023u) { return vec2u(0u, a.y & 0x80000000u); }
  if (e >= 1075u) { return a; }
  if (e < 1043u) { return vec2u(0u, a.y & ~(0xfffffu >> (e - 1023u))); }
  return vec2u(a.x & ~(0xffffffffu >> (e - 1043u)), a.y);
}
// (As the compiler's own library does it, multiplication by multiplication.)
fn d_powi(x: vec2u, n: i32) -> vec2u {
  var r = vec2u(0u, 0x3ff00000u); var a = x; var b = n;
  loop { if ((b & 1) != 0) { r = d_mul(r, a); } b /= 2; if (b == 0) { break; } a = d_mul(a, a); }
  if (n < 0) { return d_div(vec2u(0u, 0x3ff00000u), r); }
  return r;
}
