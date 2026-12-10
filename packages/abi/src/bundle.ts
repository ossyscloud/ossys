// The layout of a bundle in the system image (manifest format 4), shared by the image builder
// (packages/image) and the reader (image.ts): one blob holding the contents of every file whose
// `bundle` names it, each distinct content once, in the order of the files' paths (sorted as
// strings), one after another.

/** The contents in a bundle, in order: each distinct hash of the files in it, with its size. */
export function bundleMembers(files: Readonly<Record<string, { hash: string; size: number; bundle?: string }>>, bundle: string): [string, number][] {
  const out = new Map<string, number>();
  for (const path of Object.keys(files).filter((p) => files[p]!.bundle === bundle).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
    const f = files[path]!;
    if (!out.has(f.hash)) out.set(f.hash, f.size);
  }
  return [...out];
}
