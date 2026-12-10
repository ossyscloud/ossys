// `/usr/bin/node`: a WebAssembly module whose only import is `ossys_node.run`. The kernel's
// pickPersonality sees that import module and starts the process on the Node personality, which runs the
// script named in the arguments; the module itself is never instantiated. The image builder writes these
// 38 bytes (packages/image/src/cli.ts).
const name = (s: string) => [s.length, ...Array.from(s, (c) => c.charCodeAt(0))];

export const NODE_STUB = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // "\0asm", version 1
  0x01, 0x04, 0x01, 0x60, 0x00, 0x00, // the type section: one type, () -> ()
  0x02, 0x12, 0x01, ...name("ossys_node"), ...name("run"), 0x00, 0x00, // the import section: ossys_node.run, a function of type 0
]);

/** The import module that marks the stub (packages/kernel's pickPersonality). */
export const NODE_IMPORT = "ossys_node";
