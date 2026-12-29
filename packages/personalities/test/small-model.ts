/**
 * A language model of 90 KB, made here: one layer that adds nothing, over the 256 bytes as tokens, so that what follows a
 * byte is what `says` gives after it, a chain that ends the answer at its last.
 */
export function smallModel(says: string): Uint8Array {
  const vocab = 259, dim = 32, byte = (c: string) => 3 + c.charCodeAt(0), end = 2;
  const out: Uint8Array[] = [];
  const bytes = (n: number, set: (v: DataView) => void) => { const b = new Uint8Array(n); set(new DataView(b.buffer)); out.push(b); };
  const u32 = (n: number) => bytes(4, (v) => v.setUint32(0, n, true)), u64 = (n: number) => bytes(8, (v) => v.setBigUint64(0, BigInt(n), true));
  const f32 = (n: number) => bytes(4, (v) => v.setFloat32(0, n, true));
  const str = (t: string) => { const b = new TextEncoder().encode(t); u64(b.length); out.push(b); };
  const array = <T>(type: number, items: T[], put: (item: T) => void) => { u32(9); u32(type); u64(items.length); items.forEach(put); };
  const meta: [string, () => void][] = [
    ["general.architecture", () => { u32(8); str("llama"); }],
    ...([["context_length", 512], ["embedding_length", dim], ["block_count", 1], ["feed_forward_length", dim], ["attention.head_count", 1]] as const)
      .map(([k, n]): [string, () => void] => [`llama.${k}`, () => { u32(4); u32(n); }]),
    ["llama.attention.layer_norm_rms_epsilon", () => { u32(6); f32(1e-5); }],
    ["tokenizer.ggml.model", () => { u32(8); str("llama"); }],
    ["tokenizer.ggml.tokens", () => array(8, ["<unk>", "<s>", "</s>", ...Array.from({ length: 256 }, (_, i) => `<0x${i.toString(16).toUpperCase().padStart(2, "0")}>`)], str)],
    ["tokenizer.ggml.scores", () => array(6, Array(vocab).fill(0) as number[], f32)],
    ["tokenizer.ggml.token_type", () => array(5, Array.from({ length: vocab }, (_, i) => (i === 0 ? 2 : i < 3 ? 3 : 6)), u32)],
    ["tokenizer.chat_template", () => { u32(8); str("{% for m in messages %}{{ '<|im_start|>' + m['role'] + '\\n' + m['content'] + '<|im_end|>\\n' }}{% endfor %}{% if add_generation_prompt %}{{ '<|im_start|>assistant\\n' }}{% endif %}"); }],
  ];
  // Each token a direction of its own, near enough; a token's place in the output is the direction of the one before it.
  let seed = 1;
  const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647 - 0.5;
  const embed = Array.from({ length: vocab }, () => { const v = Array.from({ length: dim }, random), l = Math.hypot(...v); return v.map((x) => x / l); });
  const next = Array.from({ length: vocab }, () => Array(dim).fill(0) as number[]);
  [...says].forEach((c, i) => { next[i + 1 < says.length ? byte(says[i + 1]!) : end] = embed[byte(c)]!; });
  const zeros = Array(dim * dim).fill(0) as number[], ones = Array(dim).fill(1) as number[];
  const tensors: [string, number[], number[]][] = [
    ["token_embd.weight", [dim, vocab], embed.flat()], ["output_norm.weight", [dim], ones], ["output.weight", [dim, vocab], next.flat()],
    ["blk.0.attn_norm.weight", [dim], ones], ["blk.0.ffn_norm.weight", [dim], ones],
    ...["attn_q", "attn_k", "attn_v", "attn_output", "ffn_gate", "ffn_down", "ffn_up"].map((n): [string, number[], number[]] => [`blk.0.${n}.weight`, [dim, dim], zeros]),
  ];
  out.push(new TextEncoder().encode("GGUF")); u32(3); u64(tensors.length); u64(meta.length);
  for (const [key, put] of meta) { str(key); put(); }
  let at = 0;
  for (const [name, shape, data] of tensors) { str(name); u32(shape.length); shape.forEach(u64); u32(0); u64(at); at += data.length * 4; }
  out.push(new Uint8Array((32 - (out.reduce((n, b) => n + b.length, 0) % 32)) % 32));
  for (const [, , data] of tensors) out.push(new Uint8Array(Float32Array.from(data).buffer));
  return Uint8Array.from(Buffer.concat(out));
}
