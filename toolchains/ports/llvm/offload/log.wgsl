// log of an exact 64-bit number: musl's log.c step by step, with its own tables, so its own bits.
fn d_log(x: vec2u) -> vec2u {
  var ix = x;
  if ((x.y >= 0x3fee0000u && x.y < 0x3ff10900u)) {
    if (all(x == vec2u(0u, 0x3ff00000u))) { return vec2u(0u); }
    let r = d_sub(x, vec2u(0x0u, 0x3ff00000u)); let r2 = d_mul(r, r); let r3 = d_mul(r, r2);
    var y = d_mul(r3, d_add(d_add(d_add(vec2u(0x55555577u, 0x3fd55555u), d_mul(r, vec2u(0xfffffdcbu, 0xbfcfffffu))), d_mul(r2, vec2u(0x9995dd0cu, 0x3fc99999u))), d_mul(r3, d_add(d_add(d_add(vec2u(0x556745a7u, 0xbfc55555u), d_mul(r, vec2u(0xa344de30u, 0x3fc24924u))), d_mul(r2, vec2u(0xa4423d65u, 0xbfbfffffu))), d_mul(r3, d_add(d_add(d_add(vec2u(0x282ad6cau, 0x3fbc7184u), d_mul(r, vec2u(0x43b068ffu, 0xbfb999ebu))), d_mul(r2, vec2u(0xf7afd085u, 0x3fb78182u))), d_mul(r3, vec2u(0x75d145cdu, 0xbfb55213u))))))));
    var w = d_mul(r, vec2u(0x0u, 0x41a00000u)); let rhi = d_sub(d_add(r, w), w); let rlo = d_sub(r, rhi); w = d_mul(d_mul(rhi, rhi), vec2u(0x0u, 0xbfe00000u));
    let hi = d_add(r, w); let lo = d_add(d_add(d_sub(r, hi), w), d_mul(d_mul(vec2u(0x0u, 0xbfe00000u), rlo), d_add(rhi, r)));
    y = d_add(y, lo); return d_add(y, hi);
  }
  let top = x.y >> 16u;
  if (top - 0x10u >= 0x7fe0u) {
    if (((x.y & 0x7fffffffu) | x.x) == 0u) { return vec2u(0u, 0xfff00000u); }
    if (all(x == vec2u(0u, 0x7ff00000u))) { return x; }
    if (top >= 0x7ff0u) { return D_NAN; }
    ix = d_mul(x, vec2u(0x0u, 0x43300000u)); ix.y -= 52u << 20u;
  }
  let tmp = ix.y - 0x3fe60000u; let i = (tmp >> 13u) % 128u; let k = bitcast<i32>(tmp) >> 20u;
  let z = vec2u(ix.x, ix.y - (tmp & 0xfff00000u)); let invc = LOG_T[2u * i]; let logc = LOG_T[2u * i + 1u]; let chi = LOG_T[2u * i + 256u]; let clo = LOG_T[2u * i + 257u];
  let r = d_mul(d_sub(d_sub(z, chi), clo), invc); let kd = d_from_i32(k);
  let w = d_add(d_mul(kd, vec2u(0xfefa3800u, 0x3fe62e42u)), logc); let hi = d_add(w, r); let lo = d_add(d_add(d_sub(w, hi), r), d_mul(kd, vec2u(0x93c76730u, 0x3d2ef357u))); let r2 = d_mul(r, r);
  return d_add(d_add(d_add(lo, d_mul(r2, vec2u(0x1u, 0xbfe00000u))), d_mul(d_mul(r, r2), d_add(d_add(vec2u(0x5551305bu, 0x3fd55555u), d_mul(r, vec2u(0xffeb4590u, 0xbfcfffffu))), d_mul(r2, d_add(vec2u(0x24f10111u, 0x3fc999b3u), d_mul(r, vec2u(0xe506c89fu, 0xbfc55575u))))))), hi);
}
