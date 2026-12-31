// The host's 64-bit numbers worked in f32: turned at each load and store, the arrays' layout untouched. F[0] gathers what
// went wrong: 1 a number too large for f32, 2 one that became zero (or below f32's normal numbers), 4 a result not finite.
fn s_load(b: vec2u) -> f32 {
  let e = (b.y >> 20u) & 0x7ffu;
  if (e > 1150u && e < 2047u) { atomicOr(&F[0], 1u); } else if (e < 897u && ((b.y & 0x7fffffffu) | b.x) != 0u) { atomicOr(&F[0], 2u); }
  return d_to_f32(b);
}
fn s_store(f: f32) -> vec2u { let b = bitcast<u32>(f); if ((b & 0x7f800000u) == 0x7f800000u) { atomicOr(&F[0], 4u); } return d_from_bits32(b); }
