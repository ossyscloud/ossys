// sin and cos of an exact 64-bit number: musl's __rem_pio2, __rem_pio2_large, __sin and __cos step by step, so its own bits.
const PIO2 = array<vec2u, 8>(vec2u(0x40000000u, 0x3ff921fbu), vec2u(0x0u, 0x3e74442du), vec2u(0x80000000u, 0x3cf84698u), vec2u(0x60000000u, 0x3b78cc51u), vec2u(0x80000000u, 0x39f01b83u), vec2u(0x40000000u, 0x387a2520u), vec2u(0x80000000u, 0x36e38222u), vec2u(0x0u, 0x3569f31du));
const TWO_OVER_PI = array<i32, 66>(0xa2f983, 0x6e4e44, 0x1529fc, 0x2757d1, 0xf534dd, 0xc0db62, 0x95993c, 0x439041, 0xfe5163, 0xabdebb, 0xc561b7, 0x246e3a, 0x424dd2, 0xe00649, 0x2eea09, 0xd1921c, 0xfe1deb, 0x1cb129, 0xa73ee8, 0x8235f5, 0x2ebb44, 0x84e99c, 0x7026b4, 0x5f7e41, 0x3991d6, 0x398353, 0x39f49c, 0x845f8b, 0xbdf928, 0x3b1ff8, 0x97ffde, 0x05980f, 0xef2f11, 0x8b5a0a, 0x6d1f6d, 0x367ecf, 0x27cb09, 0xb74f46, 0x3f669e, 0x5fea2d, 0x7527ba, 0xc7ebe5, 0xf17b3d, 0x0739f7, 0x8a5292, 0xea6bfb, 0x5fb11f, 0x8d5d08, 0x560330, 0x46fc7b, 0x6babf0, 0xcfbc20, 0x9af436, 0x1da9e3, 0x91615e, 0xe61b08, 0x659985, 0x5f14a0, 0x68408d, 0xffd880, 0x4d7327, 0x310606, 0x1556ca, 0x73a8c9, 0x60e27b, 0xc08c6b);
fn d_scale(a: vec2u, n: i32) -> vec2u { if (((a.y & 0x7fffffffu) | a.x) == 0u) { return a; } return vec2u(a.x, a.y + (bitcast<u32>(n) << 20u)); }
fn d_floor(a: vec2u) -> vec2u { let t = d_trunc(a); if (d_lt(a, t)) { return d_sub(t, vec2u(0x0u, 0x3ff00000u)); } return t; }
struct Turn { n: i32, a: vec2u, b: vec2u }
fn turn_large(x: vec2u) -> Turn {
  var tx: array<vec2u, 3>; var f: array<vec2u, 20>; var q: array<vec2u, 20>; var fq: array<vec2u, 20>; var iq: array<i32, 20>;
  let ex = i32((x.y >> 20u) & 0x7ffu);
  var z = vec2u(x.x, (x.y & 0xfffffu) | (1046u << 20u));
  for (var i = 0; i < 2; i++) { tx[i] = d_from_i32(d_to_i32(z)); z = d_mul(d_sub(z, tx[i]), vec2u(0x0u, 0x41700000u)); }
  tx[2] = z;
  var jx = 2;
  while (((tx[jx].y & 0x7fffffffu) | tx[jx].x) == 0u) { jx--; }
  let e0 = ex - 1046; let jk = 4; let jv = max((e0 - 3) / 24, 0); var q0 = e0 - 24 * (jv + 1);
  for (var i = 0; i <= jx + jk; i++) { let j = jv - jx + i; if (j >= 0) { f[i] = d_from_i32(TWO_OVER_PI[j]); } else { f[i] = vec2u(0u); } }
  for (var i = 0; i <= jk; i++) { var fw = vec2u(0u); for (var j = 0; j <= jx; j++) { fw = d_add(fw, d_mul(tx[j], f[jx + i - j])); } q[i] = fw; }
  var jz = jk; var n = 0; var ih = 0;
  loop {
    z = q[jz];
    for (var j = jz; j > 0; j--) { let fw = d_from_i32(d_to_i32(d_mul(vec2u(0x0u, 0x3e700000u), z))); iq[jz - j] = d_to_i32(d_sub(z, d_mul(vec2u(0x0u, 0x41700000u), fw))); z = d_add(q[j - 1], fw); }
    z = d_scale(z, q0); let eighths = d_floor(d_mul(z, vec2u(0x0u, 0x3fc00000u))); z = d_sub(z, d_mul(vec2u(0x0u, 0x40200000u), eighths)); n = d_to_i32(z); let whole = d_from_i32(n); z = d_sub(z, whole); ih = 0;
    if (q0 > 0) { let i = iq[jz - 1] >> u32(24 - q0); n += i; iq[jz - 1] -= i << u32(24 - q0); ih = iq[jz - 1] >> u32(23 - q0); }
    else if (q0 == 0) { ih = iq[jz - 1] >> 23u; }
    else if (d_le(vec2u(0u, 0x3fe00000u), z)) { ih = 2; }
    if (ih > 0) {
      n += 1; var carry = false;
      for (var i = 0; i < jz; i++) { let j = iq[i]; if (carry) { iq[i] = 0xffffff - j; } else if (j != 0) { carry = true; iq[i] = 0x1000000 - j; } }
      if (q0 == 1) { iq[jz - 1] &= 0x7fffff; } else if (q0 == 2) { iq[jz - 1] &= 0x3fffff; }
      if (ih == 2) { z = d_sub(vec2u(0x0u, 0x3ff00000u), z); if (carry) { let u = d_scale(vec2u(0u, 0x3ff00000u), q0); z = d_sub(z, u); } }
    }
    if (((z.y & 0x7fffffffu) | z.x) != 0u) { break; }
    var j = 0;
    for (var i = jz - 1; i >= jk; i--) { j |= iq[i]; }
    if (j != 0) { break; }
    var k = 1;
    while (iq[jk - k] == 0) { k++; }
    for (var i = jz + 1; i <= jz + k; i++) { f[jx + i] = d_from_i32(TWO_OVER_PI[jv + i]); var fw = vec2u(0u); for (var m = 0; m <= jx; m++) { fw = d_add(fw, d_mul(tx[m], f[jx + i - m])); } q[i] = fw; }
    jz += k;
  }
  if (((z.y & 0x7fffffffu) | z.x) == 0u) { jz--; q0 -= 24; while (iq[jz] == 0) { jz--; q0 -= 24; } }
  else {
    z = d_scale(z, -q0);
    if (d_le(vec2u(0u, 0x41700000u), z)) { let fw = d_from_i32(d_to_i32(d_mul(vec2u(0x0u, 0x3e700000u), z))); iq[jz] = d_to_i32(d_sub(z, d_mul(vec2u(0x0u, 0x41700000u), fw))); jz++; q0 += 24; iq[jz] = d_to_i32(fw); } else { iq[jz] = d_to_i32(z); }
  }
  var fw = d_scale(vec2u(0u, 0x3ff00000u), q0);
  for (var i = jz; i >= 0; i--) { let c = d_from_i32(iq[i]); q[i] = d_mul(fw, c); fw = d_mul(fw, vec2u(0x0u, 0x3e700000u)); }
  for (var i = jz; i >= 0; i--) { fw = vec2u(0u); for (var k = 0; k <= 4 && k <= jz - i; k++) { let c = PIO2[k]; fw = d_add(fw, d_mul(c, q[i + k])); } fq[jz - i] = fw; }
  fw = vec2u(0u);
  for (var i = jz; i >= 0; i--) { fw = d_add(fw, fq[i]); }
  let a = fw; fw = d_sub(fq[0], fw);
  for (var i = 1; i <= jz; i++) { fw = d_add(fw, fq[i]); }
  n = n & 7;
  let flip = (ih != 0) != ((x.y >> 31u) != 0u);
  return Turn(select(n, -n, (x.y >> 31u) != 0u), select(a, d_neg(a), flip), select(fw, d_neg(fw), flip));
}
fn turn(x: vec2u) -> Turn {
  let ix = x.y & 0x7fffffffu; let neg = (x.y >> 31u) != 0u;
  if (ix >= 0x413921fbu) { return turn_large(x); }
  if (ix <= 0x401c463bu && !((ix <= 0x400f6a7au && (ix & 0xfffffu) == 0x921fbu) || ix == 0x4012d97cu || ix == 0x401921fbu)) {
    let k = select(select(select(4, 3, ix <= 0x4015fdbcu), 2, ix <= 0x400f6a7au), 1, ix <= 0x4002d97cu);
    let m = d_from_i32(select(k, -k, neg)); let t = d_mul(m, vec2u(0x1a626331u, 0x3dd0b461u));
    let z = d_sub(x, d_mul(m, vec2u(0x54400000u, 0x3ff921fbu))); let a = d_sub(z, t); let b = d_sub(d_sub(z, a), t);
    return Turn(select(k, -k, neg), a, b);
  }
  var fn_ = d_sub(d_add(d_mul(x, vec2u(0x6dc9c883u, 0x3fe45f30u)), vec2u(0x0u, 0x43380000u)), vec2u(0x0u, 0x43380000u)); var n = d_to_i32(fn_);
  var r = d_sub(x, d_mul(fn_, vec2u(0x54400000u, 0x3ff921fbu))); var w = d_mul(fn_, vec2u(0x1a626331u, 0x3dd0b461u)); var a = d_sub(r, w);
  if (d_lt(a, vec2u(0x54442d18u, 0xbfe921fbu))) { n--; fn_ = d_sub(fn_, vec2u(0x0u, 0x3ff00000u)); r = d_sub(x, d_mul(fn_, vec2u(0x54400000u, 0x3ff921fbu))); w = d_mul(fn_, vec2u(0x1a626331u, 0x3dd0b461u)); a = d_sub(r, w); }
  else if (d_lt(vec2u(0x54442d18u, 0x3fe921fbu), a)) { n++; fn_ = d_add(fn_, vec2u(0x0u, 0x3ff00000u)); r = d_sub(x, d_mul(fn_, vec2u(0x54400000u, 0x3ff921fbu))); w = d_mul(fn_, vec2u(0x1a626331u, 0x3dd0b461u)); a = d_sub(r, w); }
  let e = i32(ix >> 20u);
  if (e - i32((a.y >> 20u) & 0x7ffu) > 16) {
    var t = r; w = d_mul(fn_, vec2u(0x1a600000u, 0x3dd0b461u)); r = d_sub(t, w); w = d_sub(d_mul(fn_, vec2u(0x2e037073u, 0x3ba3198au)), d_sub(d_sub(t, r), w)); a = d_sub(r, w);
    if (e - i32((a.y >> 20u) & 0x7ffu) > 49) { t = r; w = d_mul(fn_, vec2u(0x2e000000u, 0x3ba3198au)); r = d_sub(t, w); w = d_sub(d_mul(fn_, vec2u(0x252049c1u, 0x397b839au)), d_sub(d_sub(t, r), w)); a = d_sub(r, w); }
  }
  return Turn(n, a, d_sub(d_sub(r, a), w));
}
fn sin_part(x: vec2u, y: vec2u, tail: bool) -> vec2u {
  let z = d_mul(x, x); let w = d_mul(z, z); let r = d_add(d_add(vec2u(0x1110f8a6u, 0x3f811111u), d_mul(z, d_add(vec2u(0x19c161d5u, 0xbf2a01a0u), d_mul(z, vec2u(0x57b1fe7du, 0x3ec71de3u))))), d_mul(d_mul(z, w), d_add(vec2u(0x8a2b9cebu, 0xbe5ae5e6u), d_mul(z, vec2u(0x5acfd57cu, 0x3de5d93au))))); let v = d_mul(z, x);
  if (!tail) { return d_add(x, d_mul(v, d_add(vec2u(0x55555549u, 0xbfc55555u), d_mul(z, r)))); }
  return d_sub(x, d_sub(d_sub(d_mul(z, d_sub(d_mul(vec2u(0x0u, 0x3fe00000u), y), d_mul(v, r))), y), d_mul(v, vec2u(0x55555549u, 0xbfc55555u))));
}
fn cos_part(x: vec2u, y: vec2u) -> vec2u {
  let z = d_mul(x, x); let w = d_mul(z, z); let r = d_add(d_mul(z, d_add(vec2u(0x5555554cu, 0x3fa55555u), d_mul(z, d_add(vec2u(0x16c15177u, 0xbf56c16cu), d_mul(z, vec2u(0x19cb1590u, 0x3efa01a0u)))))), d_mul(d_mul(w, w), d_add(vec2u(0x809c52adu, 0xbe927e4fu), d_mul(z, d_add(vec2u(0xbdb4b1c4u, 0x3e21ee9eu), d_mul(z, vec2u(0xbe8838d4u, 0xbda8fae9u))))))); let hz = d_mul(vec2u(0x0u, 0x3fe00000u), z); let u = d_sub(vec2u(0x0u, 0x3ff00000u), hz);
  return d_add(u, d_add(d_sub(d_sub(vec2u(0x0u, 0x3ff00000u), u), hz), d_sub(d_mul(z, r), d_mul(x, y))));
}
fn d_trig(x: vec2u, quarter: i32) -> vec2u {
  let ix = x.y & 0x7fffffffu;
  if (ix <= 0x3fe921fbu) {
    if (quarter == 0) { if (ix < 0x3e500000u) { return x; } return sin_part(x, vec2u(0u), false); }
    if (ix < 0x3e46a09eu) { return vec2u(0u, 0x3ff00000u); }
    return cos_part(x, vec2u(0u));
  }
  if (ix >= 0x7ff00000u) { return D_NAN; }
  let t = turn(x); let n = t.n + quarter; var r: vec2u;
  if ((n & 1) == 0) { r = sin_part(t.a, t.b, true); } else { r = cos_part(t.a, t.b); }
  if ((n & 2) != 0) { r = d_neg(r); }
  return r;
}
fn d_sin(x: vec2u) -> vec2u { return d_trig(x, 0); }
fn d_cos(x: vec2u) -> vec2u { return d_trig(x, 1); }
