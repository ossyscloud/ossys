// pow of exact 64-bit numbers: musl's pow.c step by step, with its own tables, so its own bits. Needs exp's table.
fn pow_int(y: vec2u) -> u32 { // 0 no whole number, 1 odd, 2 even
  let e = (y.y >> 20u) & 0x7ffu;
  if (e < 0x3ffu) { return 0u; }
  if (e > 0x3ffu + 52u) { return 2u; }
  let n = 0x3ffu + 52u - e; let one = w_shl(vec2u(1u, 0u), n); let below = w_sub(one, vec2u(1u, 0u));
  if (any((y & below) != vec2u(0u))) { return 0u; }
  return select(2u, 1u, any((y & one) != vec2u(0u)));
}
fn pow_exp(x: vec2u, xtail: vec2u, sign: u32) -> vec2u {
  var abstop = (x.y >> 20u) & 0x7ffu;
  if (abstop - 0x3c9u >= 0x3fu) {
    if (abstop - 0x3c9u >= 0x80000000u) { return vec2u(0u, 0x3ff00000u ^ sign); }
    if (abstop >= 0x409u) { if ((x.y >> 31u) != 0u) { return vec2u(0u, sign); } return vec2u(0u, 0x7ff00000u | sign); }
    abstop = 0u;
  }
  let ks = d_add(d_mul(vec2u(0x652b82feu, 0x40671547u), x), vec2u(0x0u, 0x43380000u)); let ki = ks.x; let kd = d_sub(ks, vec2u(0x0u, 0x43380000u));
  let r = d_add(d_add(d_add(x, d_mul(kd, vec2u(0xfefa0000u, 0xbf762e42u))), d_mul(kd, vec2u(0xbc9e3b3au, 0xbd0cf79au))), xtail);
  let i = 2u * (ki % 128u); let tail = EXP_T[i]; var sb = EXP_T[i + 1u]; sb.y += (ki << 13u) + sign; let r2 = d_mul(r, r);
  let tmp = d_add(d_add(d_add(tail, r), d_mul(r2, d_add(vec2u(0xfffffdbdu, 0x3fdfffffu), d_mul(r, vec2u(0x5555543cu, 0x3fc55555u))))), d_mul(d_mul(r2, r2), d_add(vec2u(0xcf172b91u, 0x3fa55555u), d_mul(r, vec2u(0x67a4d017u, 0x3f811111u)))));
  if (abstop != 0u) { return d_add(sb, d_mul(sb, tmp)); }
  if ((ki & 0x80000000u) == 0u) { sb.y -= 1009u << 20u; return d_mul(vec2u(0x0u, 0x7f000000u), d_add(sb, d_mul(sb, tmp))); }
  sb.y += 1022u << 20u;
  var y = d_add(sb, d_mul(sb, tmp));
  if (d_lt(d_abs(y), vec2u(0u, 0x3ff00000u))) {
    let one = vec2u(0u, 0x3ff00000u | (y.y & select(0u, 0x80000000u, d_lt(y, vec2u(0u)))));
    var lo = d_add(d_sub(sb, y), d_mul(sb, tmp)); let hi = d_add(one, y); lo = d_add(d_add(d_sub(one, hi), y), lo);
    y = d_sub(d_add(hi, lo), one);
    if (((y.y & 0x7fffffffu) | y.x) == 0u) { y = vec2u(0u, sb.y & 0x80000000u); }
  }
  return d_mul(vec2u(0x0u, 0x100000u), y);
}
fn d_pow(x: vec2u, y: vec2u) -> vec2u {
  let one = vec2u(0u, 0x3ff00000u); let inf = vec2u(0u, 0x7ff00000u);
  var ix = x; var sign = 0u; var topx = x.y >> 20u; let topy = (y.y >> 20u) & 0x7ffu; let ax = d_abs(x); let ay = d_abs(y);
  if (topx - 1u >= 0x7feu || topy - 0x3beu >= 0x80u) {
    let yneg = (y.y >> 31u) != 0u;
    if (topy == 0x7ffu || all(ay == vec2u(0u))) {
      if (all(ay == vec2u(0u)) || all(x == one)) { return one; }
      if (d_isnan(x) || d_isnan(y)) { return D_NAN; }
      if (all(ax == one)) { return one; }
      if (d_lt(ax, one) == !yneg) { return vec2u(0u); }
      return inf;
    }
    if ((topx & 0x7ffu) == 0x7ffu || all(ax == vec2u(0u))) {
      var x2 = d_mul(x, x);
      if ((x.y >> 31u) != 0u && pow_int(y) == 1u) { x2 = d_neg(x2); }
      if (yneg) { return d_div(vec2u(0x0u, 0x3ff00000u), x2); }
      return x2;
    }
    if ((x.y >> 31u) != 0u) {
      let n = pow_int(y);
      if (n == 0u) { return D_NAN; }
      if (n == 1u) { sign = 0x80000000u; }
      ix = ax; topx &= 0x7ffu;
    }
    if (topy - 0x3beu >= 0x80u) {
      if (all(ix == one)) { return one; }
      let big = d_lt(one, ix);
      if (topy < 0x3beu) { if (big) { return d_add(one, y); } return d_sub(one, y); }
      if (big == !yneg) { return inf; }
      return vec2u(0u);
    }
    if (topx == 0u) { ix = d_mul(x, vec2u(0x0u, 0x43300000u)); ix.y &= 0x7fffffffu; ix.y -= 52u << 20u; }
  }
  // The logarithm, in two parts.
  let tmp = w_sub(ix, vec2u(0x00000000u, 0x3fe69555u)); let i = (tmp.y >> 13u) % 128u; let k = bitcast<i32>(tmp.y) >> 20u;
  let z = vec2u(ix.x, ix.y - (tmp.y & 0xfff00000u)); let invc = POW_T[3u * i]; let logc = POW_T[3u * i + 1u]; let logctail = POW_T[3u * i + 2u];
  let kd = d_from_i32(k); let zhi = vec2u(0u, z.y + (z.x >> 31u)); let zlo = d_sub(z, zhi);
  let rhi = d_sub(d_mul(zhi, invc), vec2u(0x0u, 0x3ff00000u)); let rlo = d_mul(zlo, invc); let r = d_add(rhi, rlo);
  let t1 = d_add(d_mul(kd, vec2u(0xfefa3800u, 0x3fe62e42u)), logc); let t2 = d_add(t1, r); let lo1 = d_add(d_mul(kd, vec2u(0x93c76730u, 0x3d2ef357u)), logctail); let lo2 = d_add(d_sub(t1, t2), r);
  let ar = d_mul(vec2u(0x0u, 0xbfe00000u), r); let ar2 = d_mul(r, ar); let ar3 = d_mul(r, ar2); let arhi = d_mul(vec2u(0x0u, 0xbfe00000u), rhi); let arhi2 = d_mul(rhi, arhi);
  let h = d_add(t2, arhi2); let lo3 = d_mul(rlo, d_add(ar, arhi)); let lo4 = d_add(d_sub(t2, h), arhi2);
  let p = d_mul(ar3, d_add(d_add(vec2u(0x55555560u, 0xbfe55555u), d_mul(r, vec2u(0x6u, 0x3fe00000u))), d_mul(ar2, d_add(d_add(vec2u(0x9959554eu, 0x3fe99999u), d_mul(r, vec2u(0x5529a47au, 0xbfe55555u))), d_mul(ar2, d_add(vec2u(0x9b4845e9u, 0xbff2495bu), d_mul(r, vec2u(0x8b263fc3u, 0x3ff0002bu))))))));
  let l = d_add(d_add(d_add(d_add(lo1, lo2), lo3), lo4), p); let hi = d_add(h, l); let lo = d_add(d_sub(h, hi), l);
  let yhi = vec2u(y.x & 0xf8000000u, y.y); let ylo = d_sub(y, yhi); let lhi = vec2u(hi.x & 0xf8000000u, hi.y); let llo = d_add(d_sub(hi, lhi), lo);
  return pow_exp(d_mul(yhi, lhi), d_add(d_mul(ylo, lhi), d_mul(y, llo)), sign);
}
