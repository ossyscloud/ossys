// Video layers (ADR 0159): decoded pictures shown in a program's window with no copy through its memory. A program that
// decodes with the browser's decoder has a control block, shared memory its helper worker, its threads and the page all
// map (packages/personalities/src/vdec.ts says what is at its start); at LAYERS.AT are its layers. A layer is a canvas
// the page puts under the one window that shows the surface named, and hands to the helper, which draws the pictures in
// it. Where it stands is words here: the program writes them, the page reads them each animation frame it looks at the
// surface, and no message is sent for a picture. It is seen where the surface's own frame (OpenGL ES's) is clear.
//
// The page is told of the block by the kernel worker's host with the first surface that process shows, so whose it is
// is the host's word, and it is looked at only where a surface of that same process says so in its own header
// (SURFACE.VIDEO). A program can so put a picture behind its own surfaces and nowhere else.
export const LAYERS = { AT: 528, WORDS: 16, MOST: 8 } as const;
/** The control block's word the kernel worker's host sets once it has the block. */
export const VIDEO_ACK = 15;
export const VIDEO_BYTES = (LAYERS.AT + LAYERS.MOST * LAYERS.WORDS) * 4;
/**
 * A layer's words. The program's: USED (0 free, else a number of its own for each opening), SURFACE (the surface it is
 * behind), X to H (its place, in the surface's pixels), SHOWN. The helper's: STATE (the page's too, where it has no
 * canvas to give). The page's: SEEN, whether the window is in sight.
 */
export const LAYER = { USED: 0, SURFACE: 1, X: 2, Y: 3, W: 4, H: 5, SHOWN: 6, STATE: 7, SEEN: 8 } as const;
export const LAYER_STATE = { WAITING: 0, READY: 1, FAILED: -1 } as const;
/** What the page posts to the helper: a layer's canvas, that it has gone, or (neither) that the window can be seen again. */
export type LayerMessage = { layer: number; used: number; canvas?: OffscreenCanvas; gone?: true };
