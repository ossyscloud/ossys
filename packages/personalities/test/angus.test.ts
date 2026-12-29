// !Angus (packages/apps/Utilities/!Angus: anguslib.py) on the whole stack in Node: the key set by Configure's program, used
// for Angus's requests and refused to every other program; both formats read as a provider streams them, its errors in plain
// words, tries made again; a model's text made fit to show; the history; and the model inside OSSys, held between questions.
// The providers are a scripted stand-in: nothing goes to a real one.
import { existsSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FsOpenFlags } from "@ossys/abi";
import { NodeRelay as FakeRelay } from "@ossys/modules/node";
import { ETC } from "./net-helpers.ts";
import { pythonBuilt, pythonFiles } from "./python-port.ts";
import { smallModel } from "./small-model.ts";
import { bootStack, type Stack } from "./stack.ts";

const KEY = "sk-stand-in-0123456789";
const ANGUS = "/apps/Utilities/!Angus", TALK = new URL("../../../.cache/ports/out/usr/bin/llama-talk", import.meta.url);
const sse = (...events: (object | string)[]) => new Response(events.map((e) => (typeof e === "string" ? e : `data: ${JSON.stringify(e)}\n\n`)).join(""));
const words = (content: string, finish: string | null = null) => ({ choices: [{ delta: { content }, finish_reason: finish }] });

describe.skipIf(!pythonBuilt)("!Angus's library", () => {
  let s: Stack, relay: FakeRelay;
  const asked: { url: string; headers: Headers; body: string }[] = [], answers: (() => Response)[] = [];

  beforeAll(async () => {
    relay = new FakeRelay();
    relay.fetch = async (url: string, init?: RequestInit) => {
      asked.push({ url, headers: new Headers(init?.headers), body: init?.body ? new TextDecoder().decode(init.body as Uint8Array) : "" });
      return (answers.shift() ?? (() => new Response("", { status: 500 })))();
    };
    const files = pythonFiles({ ...ETC, "apps/Utilities/!Angus/anguslib.py": new URL("../../apps/Utilities/!Angus/anguslib.py", import.meta.url) });
    if (existsSync(TALK)) files["usr/bin/llama-talk"] = TALK;
    s = await bootStack(files, { net: relay.port(), options: [["network.token", relay.token]] });
    for (const d of ["apps/!Configure", "home/.local/share"]) await s.run(`/bin/python -c "import os; os.makedirs('/${d}', exist_ok=True)"`);
  }, 120_000);
  afterAll(() => relay.kill());

  /** Runs `script` as the application at `app` (its !RunImage.py), which is what the grants go by. */
  async function python(app: string, script: string): Promise<string> {
    const f = await s.root.openAtAsync(`${app.slice(1)}/!RunImage.py`, FsOpenFlags.write | FsOpenFlags.create | FsOpenFlags.truncate, 0o755);
    if (!f.ok) throw new Error(f.error);
    await f.value.writeAsync(new TextEncoder().encode(`import sys, json, os, threading, time, ossys\nsys.path.insert(0, "${ANGUS}")\nimport anguslib as a\nstop = threading.Event()\n${script}\n`));
    await f.value.dropAsync();
    return s.run(`/bin/python ${app}/!RunImage.py`, 100_000);
  }
  const set = (provider: string) => python("/apps/!Configure", `k = ossys.lookup("ossys:model/keeper@0.1"); k.set("${provider}", "", "some-model", 100, b"${KEY}"); print(k.status())`);
  const ask = String.raw`
asker = ossys.lookup("ossys:model/asker@0.1")
def ask(*texts):
    said = [{"role": "user" if i % 2 == 0 else "assistant", "text": t} for i, t in enumerate(texts)]
    r = a.converse(a.Provider(asker, asker.status()), said, lambda t: None, stop)
    print(json.dumps([r["text"], r["end"], r["used"], r["left_out"], str(r["why"] or "")]))
a.WAITS = (0.01, 0.01, 0.01)
`;

  it("asks with the key Configure set, which it cannot read, in both formats; tries again where that helps; says errors plainly", async () => {
    const shown = await set("openai");
    expect(shown).toContain("'has_key': True");
    expect(shown).not.toContain(KEY);
    // No other program may ask, or set; and Angus may not set.
    expect(await python("/tmp", `
for name in ("keeper", "asker"):
    try:
        print(ossys.lookup(f"ossys:model/{name}@0.1").status())
    except LookupError as e:
        print("refused" if "denied" in str(e) else e)`)).toBe("refused\nrefused\n");
    expect(await python(ANGUS, `
try:
    ossys.lookup("ossys:model/keeper@0.1").status()
except LookupError as e:
    print("refused" if "denied" in str(e) else e)
print(${JSON.stringify(KEY)} in str(ossys.lookup("ossys:model/asker@0.1").status()))`)).toBe("refused\nFalse\n");

    answers.push(
      () => sse(": PROCESSING\n\n", words("Hel"), words("lo é"), words("", "stop"), { choices: [], usage: { prompt_tokens: 30, completion_tokens: 4, total_tokens: 34 } }, "data: [DONE]\n\n"),
      () => new Response("busy", { status: 503 }), () => new Response("{}", { status: 429 }), () => sse(words("ok", "length")),
      () => new Response(JSON.stringify({ error: { type: "insufficient_quota", message: "You exceeded" } }), { status: 429 }),
      () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${KEY}` } }), { status: 401 }),
      () => new Response(JSON.stringify({ error: { code: "context_length_exceeded", message: "maximum" } }), { status: 400 }), () => sse(words("short", "stop")),
      () => sse(words("Half"), { error: { code: 502, message: "gone" } }),
    );
    const out = (await python(ANGUS, `${ask}
ask("Hi")
ask("a")
ask("b")
ask("c")
ask("one " * 50, "two", "three")
ask("d")`)).trim().split("\n").map((l) => JSON.parse(l) as [string, string, number, number, string]);
    expect(out[0]).toEqual(["Hello é", "stop", 34, 0, ""]);
    expect(out[1]!.slice(0, 2)).toEqual(["ok", "length"]);
    expect(out[2]).toEqual(["", "failed", 0, 0, expect.stringContaining("no credit left")]);
    expect(out[3]).toEqual(["", "failed", 0, 0, expect.stringContaining("did not accept the key")]);
    expect(out[4]).toEqual(["short", "stop", expect.any(Number), 2, ""]);
    expect(out[5]).toEqual(["Half", "failed", expect.any(Number), 0, expect.stringContaining("in trouble just now (error 502)")]);
    expect(asked.length).toBe(9);
    for (const q of asked) expect([q.url, q.headers.get("authorization"), q.body.includes(KEY)]).toEqual(["https://api.openai.com/v1/chat/completions", `Bearer ${KEY}`, false]);
    const sent = JSON.parse(asked[0]!.body) as Record<string, unknown>;
    expect(Object.keys(sent).sort()).toEqual(["max_completion_tokens", "messages", "model", "store", "stream", "stream_options"]);
    expect((sent.messages as object[]).slice(1)).toEqual([{ role: "user", content: "Hi" }]);

    await set("anthropic");
    asked.length = 0;
    answers.push(() => sse("event: message_start\n", { type: "message_start", message: { usage: { input_tokens: 20, cache_read_input_tokens: 3, output_tokens: 1 } } }, { type: "ping" },
      { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "hm" } }, { type: "content_block_delta", delta: { type: "text_delta", text: "Woof" } }, { type: "new_kind" },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } }, { type: "message_stop" }),
    () => sse({ type: "error", error: { type: "overloaded_error", message: "x" } }), () => sse({ type: "message_delta", delta: { stop_reason: "refusal" }, usage: { output_tokens: 1 } }));
    expect(await python(ANGUS, `${ask}\nask("Hi")\nask("Hi")`)).toBe('["Woof", "stop", 30, 0, ""]\n["", "refused", 1, 0, ""]\n');
    expect(asked.map((q) => [q.url, q.headers.get("x-api-key")])).toEqual(Array(3).fill(["https://api.anthropic.com/v1/messages", KEY]));
    expect(Object.keys(JSON.parse(asked[0]!.body) as object).sort()).toEqual(["max_tokens", "messages", "model", "stream", "system"]);
    // Nowhere a program may look, nor in the log.
    expect(await python("/tmp", String.raw`
found = [os.path.join(d, n) for top in ("/home", "/tmp", "/etc", "/var", "/apps") for d, _, names in os.walk(top) for n in names if n != "!RunImage.py"]
needle, seen = b"sk-stand" + b"-in-0123", 0
for path in found:
    try:
        with open(path, "rb") as f:
            seen += 1
            if needle in f.read():
                print(path)
    except OSError:
        pass
print(seen > 5)`)).toBe("True\n");
    expect(s.host.logs.join("\n")).not.toContain(KEY);
  }, 200_000);

  it("shows a model's text only escaped, its links as numbers; keeps conversations a line a message, for their owner alone", async () => {
    expect(await python(ANGUS, String.raw`
links = []
def link(url, label):
    links.append(url)
    return f'<a href="{len(links)}">{label}</a>'
r = lambda t: print(a.render(t, link))
r('<img src=x onerror=alert(1)> **b** *i* \x60<b>\x60 "q" \u202ex')
r("[click](javascript:alert(1)) [ok](https://a.example/?x=1&y=2) [https://bank.example](https://evil.example/) ![pic](https://t.example/p.png)")
r("# Head\n- one\n  - in\n- two\n\n1. a\n\n| a | <i> |\n|---|---|\n| 1 | 2 |\n\x60\x60\x60html\n<script>\n\x60\x60\x60")
print(links)
t = time.monotonic()
for hostile in ("*" * 20000, "[" * 9000 + "](" * 9000, "> " * 9000, "- " * 9000, "**a " * 9000, "\x60" * 19999, "|" * 9000 + "\n|-", "[a](" * 9000):
    assert "<script" not in a.render(hostile, link)
print(time.monotonic() - t < 30)
h = a.History()
c = h.new()
c.add("user", "Where is\nthe dog?")
c.add("assistant", "Here \u00e9.", model="m")
with open(h.path(c.name), "ab") as f:
    f.write(b'{"role": "user", "te')      # as a crash may leave it
c = h.open(c.name)
c.add("user", "Again")
c.rename("The dog")
print(oct(os.stat(a.HOME).st_mode & 0o777), oct(os.stat(h.path(c.name)).st_mode & 0o777), [(t.title, [m["text"] for m in t.messages]) for t in h.all()])
print(a.fit([{"role": "user", "text": "bad"}, {"role": "assistant", "text": "", "end": "refused"}, {"role": "user", "text": "x"}, {"role": "user", "text": "y"}], 100))
u = a.Used(); u.add(5); u.add(6); print(a.Used().today())
h.delete(c.name); print(h.all())
`)).toBe(`<p>&lt;img src=x onerror=alert(1)&gt; <strong>b</strong> <em>i</em> <code>&lt;b&gt;</code> &quot;q&quot; x</p>
<p>click <a href="1">ok</a> <small>(a.example)</small> <a href="2">https://bank.example</a> <small>(evil.example)</small> <a href="3">picture: pic</a> <small>(t.example)</small></p>
<h4>Head</h4><ul><li>one<ul><li>in</li></ul></li><li>two</li></ul><ol><li>a</li></ol><table><tr><th>a</th><th>&lt;i&gt;</th></tr><tr><td>1</td><td>2</td></tr></table><pre><code>&lt;script&gt;</code></pre>
['https://a.example/?x=1&y=2', 'https://evil.example/', 'https://t.example/p.png']
True
0o700 0o600 [('The dog', ['Where is\\nthe dog?', 'Here é.', 'Again'])]
([{'role': 'user', 'content': 'x\\n\\ny'}], 0)
11
[]
`);
  }, 120_000);

  it.skipIf(!existsSync(TALK))("holds the model inside OSSys between questions, stops it when told, and says what is too long", async () => {
    for (const [name, says] of [["small", "\nYes."], ["round", "\nabcdefghijklmn\n"]] as const) {
      const f = await s.root.openAtAsync(`tmp/${name}.gguf`, FsOpenFlags.write | FsOpenFlags.create, 0o644);
      if (!f.ok) throw new Error(f.error);
      await f.value.writeAsync(smallModel(says));
      await f.value.dropAsync();
    }
    expect(await python(ANGUS, String.raw`
m = a.Inside("/tmp/small.gguf", 2)
ask = lambda said: a.converse(m, [{"role": "user" if i % 2 == 0 else "assistant", "text": t} for i, t in enumerate(said)], lambda t: None, stop)
print([ask(["Is it?"])[k] for k in ("text", "end", "used")])
first = m.process.pid
print(ask(["Is it?", "Yes.", "Is it so?"])["text"], m.process.pid == first)
print(str(ask(["? " * 9000])["why"])[:25])
r = ask(["? " * 5000, "Yes.", "Is it?"])
print(r["text"], r["left_out"], m.process.pid == first)
m.close()
print(m.process)
`)).toBe("['Yes.', 'stop', 0]\nYes. True\nThat is too long for the \nYes. 2 True\nNone\n");
  }, 120_000);
});
