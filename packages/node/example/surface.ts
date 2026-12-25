// A Node program that draws its own pixels: a canvas window with a pixel surface (wimp.Surface, as QuickJS's
// and Python's), a pattern that moves a frame at a time, and a press of the mouse that puts a white square where it
// was. Not in the image: an example of how one is written (typechecked by packages/node/example/tsconfig.json).
//
//     node surface.js       (the JavaScript made from this with the types taken out)
import * as wimp from "ossys/wimp";

const win = wimp.createCanvas("Pattern", 160, 120);
win.setInput(true, false); // raw input: presses with their positions, read with pollInput
const s = new wimp.Surface(win, 160, 120);
const marks: [number, number][] = [];

for (let t = 0; ; t++) {
  for (let y = 0; y < s.height; y++) {
    for (let x = 0; x < s.width; x++) {
      const at = (y * s.width + x) * 4;
      s.pixels[at] = (x + t) & 255;
      s.pixels[at + 1] = (y * 2) & 255;
      s.pixels[at + 2] = (x ^ y) & 255;
    }
  }
  for (const [x, y] of marks) s.fill([255, 255, 255], x - 3, y - 3, 7, 7);
  s.present();
  // (Paced by the screen: the next frame is drawn once this one has been taken.)
  s.wait(100);
  let closed = false;
  for (const e of await wimp.pollInput(0)) {
    if (e.kind === "window-closed") closed = true;
    if (e.kind === "pointer-down") marks.push([e.x, e.y]);
  }
  if (closed) break;
}
s.free();
win.drop();
