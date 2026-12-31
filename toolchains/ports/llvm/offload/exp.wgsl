// exp of an exact 64-bit number: musl's own steps and table (its exp_data), so musl's own bits.
fn d_exp(x: vec2u) -> vec2u {
  let abstop = (x.y >> 20u) & 0x7ffu; var special = false; let one = vec2u(0x0u,0x3ff00000u);
  if (abstop - 0x3c9u >= 0x3fu) {
    if (abstop - 0x3c9u >= 0x80000000u) { return d_add(one, x); }
    if (abstop >= 0x409u) { if (all(x == vec2u(0u, 0xfff00000u))) { return vec2u(0u); } if (abstop >= 0x7ffu) { return d_add(one, x); } if ((x.y >> 31u) == 1u) { return vec2u(0u); } return vec2u(0u, 0x7ff00000u); }
    special = true;
  }
  let sh = vec2u(0x0u,0x43380000u); let ks = d_add(d_mul(vec2u(0x652b82feu,0x40671547u), x), sh); let ki = ks.x; let kd = d_sub(ks, sh);
  let r = d_add(d_add(x, d_mul(kd, vec2u(0xfefa0000u,0xbf762e42u))), d_mul(kd, vec2u(0xbc9e3b3au,0xbd0cf79au)));
  let i = 2u * (ki % 128u); let tail = EXP_T[i]; var sb = EXP_T[i + 1u]; sb.y += ki << 13u; let r2 = d_mul(r, r);
  let tmp = d_add(d_add(d_add(tail, r), d_mul(r2, d_add(vec2u(0xfffffdbdu,0x3fdfffffu), d_mul(r, vec2u(0x5555543cu,0x3fc55555u))))), d_mul(d_mul(r2, r2), d_add(vec2u(0xcf172b91u,0x3fa55555u), d_mul(r, vec2u(0x67a4d017u,0x3f811111u)))));
  if (!special) { return d_add(sb, d_mul(sb, tmp)); }
  if ((ki & 0x80000000u) == 0u) { sb.y -= 1009u << 20u; return d_mul(vec2u(0x0u,0x7f000000u), d_add(sb, d_mul(sb, tmp))); }
  sb.y += 1022u << 20u; let st = d_mul(sb, tmp); var y = d_add(sb, st);
  if (d_lt(y, one)) { var lo = d_add(d_sub(sb, y), st); let hi = d_add(one, y); lo = d_add(d_add(d_sub(one, hi), y), lo); y = d_sub(d_add(hi, lo), one); if (d_eq(y, vec2u(0u))) { y = vec2u(0u); } }
  return d_mul(vec2u(0x0u,0x100000u), y);
}
