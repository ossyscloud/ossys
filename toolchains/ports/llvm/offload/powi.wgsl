fn f_powi(x: f32, n: i32) -> f32 {
  var r = 1.0; var a = x; var b = n;
  loop { if ((b & 1) != 0) { r = r * a; } b /= 2; if (b == 0) { break; } a = a * a; }
  return select(r, 1.0 / r, n < 0);
}
