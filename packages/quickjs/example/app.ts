#!/bin/qjs
// An application in TypeScript, as one is written: packages/apps/!Name/!Run.ts,
// which `pnpm image` ships as !Run.js with the types taken out (tools/strip.ts) and `pnpm
// typecheck` checks against the library in ../lib. No bundled application is in TypeScript at
// present, so this one stands for them: it is typechecked with the applications, and
// packages/personalities/test/ports.test.ts strips it and runs it on /bin/qjs.
//   app.js            makes interface calls and starts a program
//   app.js window     a desktop program: a window of text, until it is closed
//   app.js surface    a canvas showing the program's own pixels, with raw input, until resized
import * as native from "ossys:native";
import * as ossys from "ossys";
import * as wimp from "ossys/wimp";

function calls(): void {
  const env: ossys.SystemEnv = ossys.lookup("ossys:system/env@1");
  console.log(env.get("HOME"), env.get("NO_SUCH_VARIABLE"));
  const me: ossys.KernelProcessInfo | undefined = ossys.lookup("ossys:kernel/process@0.2").list().find((p) => p.name === "app.js");
  console.log(me?.args.join(" "));
  try { ossys.lookup("ossys:fs/fileswitch@0.3").root().openAt("no/such/file", ossys.FsOpenFlags.read, 0); } catch (e) { console.log(e instanceof ossys.OssysError && e.code); }
  const child = ossys.start(["hello", "from", "a script"], { newSession: true });
  console.log(JSON.stringify(child.wait()));
  try { ossys.start(["nosuchprogram"]); } catch (e) { console.log((e as ossys.OssysError).code); }
}

function desktop(): void {
  const win: ossys.DesktopWindow = wimp.createText("Example");
  win.setText("An application in TypeScript.");
  for (;;) {
    const event: ossys.DesktopEvent = wimp.poll();
    if (event.kind === "window-closed") break;
  }
  win.drop();
}

/** A pixel surface: an orange picture with a navy square, then raw input until the window is resized. */
function surface(): void {
  const win = wimp.createCanvas("Surface", 40, 30);
  win.setInput(true, true);
  const s = new wimp.Surface(win, 40, 30, "BGRX");
  s.fill([255, 128, 0]);
  s.fill([0, 0, 128], 10, 10, 5, 5);
  console.log(s.present(), s.present([10, 10, 5, 5], [-5, -5, 8, 8]), s.wait(10));
  console.log(s.present([0, 0, 1000, 1000]));
  try { native.surfacePresent(s.token, new Uint8Array(16), 160, Int32Array.of(0, 0, 40, 30)); } catch (e) { console.log("refused:", (e as Error).message); }
  console.log("ready");
  for (;;) {
    for (const e of wimp.pollInput(5000)) {
      console.log(e.kind, e.code || e.text, e.x, e.y, e.button, e.buttons, e.modifiers, e.dy);
      if (e.kind === "window-resized") {
        s.resize(e.x, e.y);
        s.fill([1, 2, 3]);
        s.present();
        console.log(s.width, s.height, s.pixels.length);
        return;
      }
    }
  }
}

if (scriptArgs.includes("window")) desktop(); else if (scriptArgs.includes("surface")) surface(); else calls();
