"""ossys.localmodel: the language model that runs inside OSSys: where it is kept and how it is downloaded (ADR 0165).
/bin/ask and !Angus share it.

And how fast it is here (ADR 0174): `test` times it by the processor and by the graphics card, `known` gives what was found, and
`decide` says which to use. All of it stays in this browser, beside the model."""
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time

MODELS = "/var/cache/models"  # where: the browser's own storage, not /home, which may be in Dropbox (ADR 0165)


class Model:
    """One of the models offered. `keep`: which of its tensors stay on the processor when a graphics card has the rest, as a pattern
    (llama.cpp's WebGPU shaders multiply matrices in 16-bit numbers, the greatest 65,504: what a model multiplies has to be measured,
    over many texts, before a card can be trusted with it, ADR 0167)."""

    def __init__(self, choice, title, about, url, size, sha256, memory, keep):
        self.choice, self.title, self.url, self.size, self.sha256, self.memory, self.keep = choice, title, url, size, sha256, memory, keep
        self.name = url.rpartition("/")[2]
        self.path, self.gb = f"{MODELS}/{self.name}", f"{size / 1e9:.2f} GB".replace("0 GB", " GB")
        self.facts = [("Model", f"{title}, made by IBM ({about})"),
                      ("Licence", "Apache-2.0: anyone may use it, for any purpose"),
                      ("Size", f"{self.gb} to download, once, from huggingface.co"),
                      ("Memory", f"{memory} while it answers"),
                      ("Kept in", f"{MODELS}, which is this browser's own storage on this computer, not your home folder")]

    def here(self):
        return os.path.exists(self.path)


CHOSEN = "angus.local-model"     # the option that names one of these, by its `choice`
# (Why these two and no larger: ADR 0176. What goes into the products kept back is up to 176,000 and 41,000 in the first, 26,500
# in the second, whose result is 38,600: too near.)
OFFERED = [
    Model("", "Granite 4.0 1B", "1.6 billion parameters; English and eleven other languages",
          "https://huggingface.co/ibm-granite/granite-4.0-1b-GGUF/resolve/638f3dd95f5183fadecdc7b57064b5f7eb6f8b87/granite-4.0-1b-Q4_K_M.gguf",
          1023645440, "22ec0f9cc99a90185312de3c882c84e7bd6789bdd050389844380a01a831d7f1", "1.5 to 2 GB", r"blk\.(4|39)\.ffn_down"),
    Model("larger", "Granite 4.1 3B", "3.4 billion parameters; English and eleven other languages",
          "https://huggingface.co/ibm-granite/granite-4.1-3b-GGUF/resolve/ab4701481089b58a082ef63cc1cee738887293ff/granite-4.1-3b-Q4_K_M.gguf",
          2099501664, "662b0626cd58f443baea23559b469df6576a81d349649c59413b36a9fb32eb29", "2.5 to 3 GB", r"blk\.6\.ffn_down"),
]


def chosen():
    """The model chosen in Configure, Angus: the small one unless the other was."""
    want = option(CHOSEN)
    return next((m for m in OFFERED if m.choice == want), OFFERED[0])


def of(path):
    """The model offered that the file at `path` is, by its name; None for any other."""
    return next((m for m in OFFERED if m.name == os.path.basename(path)), None)


def remove():
    """Deletes every model downloaded, and what was found of their speed. How many there were."""
    there = [m for m in OFFERED if m.here()]
    for path in [m.path for m in there] + [RESULTS]:
        if os.path.exists(path):
            os.remove(path)
    return len(there)


def threads():
    """How many threads to use: half the processors, since two are often one core (the threads wait for each other by
    spinning, so more than there are cores free are slower)."""
    return max(1, min(8, (os.cpu_count() or 2) // 2))


def download(model, progress, stopped=lambda: False):
    """Downloads `model`, calling `progress` with each new hundredth. An OSError says why not; what came is then deleted."""
    from . import net
    part = model.path + ".part"
    try:
        os.listdir(MODELS)
        room = os.statvfs(MODELS)
        if room.f_bavail * room.f_frsize < model.size * 1.05:
            raise OSError(f"the browser allows this site only {room.f_bavail * room.f_frsize / 1e9:.1f} GB more; the model needs {model.size * 1.05 / 1e9:.1f} GB")
        digest, done, shown = hashlib.sha256(), 0, -1
        with net.urlopen(model.url) as answer, open(part, "wb") as file:
            while piece := answer.read(1 << 18):
                if stopped():
                    raise OSError("it was stopped")
                file.write(piece)
                digest.update(piece)
                done += len(piece)
                if done * 100 // model.size != shown:
                    shown = done * 100 // model.size
                    progress(shown)
        if done != model.size or digest.hexdigest() != model.sha256:
            raise OSError("what came is not the model expected, or not all of it")
        os.rename(part, model.path)
    finally:
        if os.path.exists(part):
            os.remove(part)


# ---- How fast it is here, and by what ----

RESULTS = MODELS + "/faster.json"
VERSION = 2             # of llama.cpp here and of the test, as far as speed goes: another number has everything tested again
KEEP_DAYS = 30          # a result is good for
TYPICAL = (600, 200)    # tokens read and written, in the question the choice is made for where none is given
MAINS, BATTERY = 1 / 0.9, 2.0   # so many times as fast the card must be: on battery only if it is done in half the time
SLOW = 90               # seconds for the typical question past which another model is worth pointing to
SECONDS = 6             # the processor may read for, in the test (the card gets the same text, and twice as long)
TICK, CHOICE = "compute.graphics-card", "angus.computes-by"     # CHOICE: "" (the faster), "processor" or "card"
NO_SHORT = "llama.cpp needs 16-bit numbers in shaders, which this graphics card, or the browser with it, has not"
OTHERS = "Le ciel est bleu parce que l'air diffuse la lumière. Der Hund schläft. 日本の首都は東京です。 Сколько будет 1024 × 768 = 786432?"
QUESTION = "Say in one sentence what the program above is for."


class Broken(Exception):
    """The model's program could not be started, failed or ended. The text: why, "" if it did not say."""


def option(name):
    """One of the desktop's options; "" where there is no desktop."""
    try:
        from . import wimp
        return wimp.get_option(name)
    except Exception:
        return ""


def environment(card, power=""):
    """The environment of a model's program. Told to leave the card alone, it takes nothing of it; on battery the browser is
    asked for the card that uses less power, and may do as it likes."""
    return {**os.environ, **({"OSSYS_WEBGPU_POWER": "low"} if power == "battery" else {})} if card else {**os.environ, "OSSYS_WEBGPU": "0"}


def card_info(power=""):
    """What webgpuinfo says of the graphics card programs have here ("none: " and why, if none)."""
    try:
        return subprocess.run(["webgpuinfo"], stdin=subprocess.DEVNULL, capture_output=True, text=True, env=environment(True, power)).stdout or "none: "
    except OSError:
        return "none: "


def no_card(info):
    """Why there is no card to try, by webgpuinfo's words; "" if there is one."""
    if info.startswith("none: "):
        return info[6:].strip() or "programs have no graphics card here"
    return "" if "16-bit numbers: yes" in info else NO_SHORT


def card_name(info):
    """The card's name, as far as the browser tells it (Firefox does not)."""
    return "" if info.startswith("none: ") else " ".join(filter(None, re.findall(r'"([^"]*)"', info.split("\n")[0])))


def may_have_faster(info):
    """Whether Chrome or Edge on Windows may have given programs the slower of two cards: the one reported looks built into an
    Intel processor, by its maker and kind (Intel's cards of their own are the "hpg" kinds and "gen-12hp"). Not that there is another."""
    card = re.search(r'maker "intel", kind "([^"]*)"', info)
    return bool(card) and not card[1].endswith(("hpg", "gen-12hp")) and bool(re.search(r"^browser: (Chrome|Edge) \d+ on Windows$", info, re.M))


def failure(errors):
    """What went wrong with the graphics card, from what the program said ("...Device error! Reason: 3, Message: a buffer of...")."""
    line = next((line for line in errors.splitlines() if "webgpu" in line.lower() and re.search("rror|ail|lost|timed out", line)), "")
    return line.rpartition("essage: ")[2].rpartition("ggml_webgpu: ")[2].strip()[:300]


def conditions(path, n=0):
    """All that a result holds for: when any of it is another, the model is tested again."""
    power = option("system.power")
    power = power if power in ("mains", "battery") else ""
    return {"version": VERSION, "model": [os.path.abspath(path), os.path.getsize(path) if os.path.exists(path) else 0], "browser": option("system.browser"), "processors": os.cpu_count() or 1,
            "threads": n or threads(), "power": power, "card": card_info(power)}


def results():
    """{"tests": what was found, the newest last, "told": whether the user was told of the tick}"""
    try:
        with open(RESULTS) as f:
            kept = json.load(f)
        return {"tests": [t for t in kept["tests"] if isinstance(t, dict) and {"on", "at", "processor", "card", "no"} <= t.keys()], "told": kept.get("told") is True}
    except (OSError, ValueError, KeyError, TypeError):
        return {"tests": [], "told": False}


def write_results(kept):
    try:
        os.listdir(MODELS)
        with open(RESULTS, "w") as f:
            json.dump(kept, f)
    except OSError:
        pass     # (it is tested again)


def known(on, now=None):
    """What was found under these conditions, if it is not too old."""
    age = lambda t: (now or time.time()) - t["at"]
    return next((t for t in reversed(results()["tests"]) if t["on"] == on and 0 <= age(t) < KEEP_DAYS * 86400), None)


def keep(tested):
    kept = results()
    kept["tests"] = [t for t in kept["tests"] if t["on"] != tested["on"]][-15:] + [tested]
    write_results(kept)


def expected(rates, tokens=TYPICAL[0], held=True):
    """Seconds until an answer of 200 tokens to `tokens` of text is written. `held`: the model is in memory already."""
    read, write, start = rates
    return (0 if held else start) + tokens / read + TYPICAL[1] / write


def decide(tested, want="", tokens=TYPICAL[0], held=True):
    """Whether the graphics card is to be used: never one that failed or gave other words, whatever is wanted; else what is
    wanted; else the card only if it is so much faster, more on battery, where the work is better done by what uses less
    power. (No browser tells what either uses. A card done in half the time has long been idle when the processor ends.)"""
    if want == "processor" or not tested or not tested["card"] or tested["no"]:
        return False
    return want == "card" or expected(tested["processor"], tokens, held) > (BATTERY if tested["on"]["power"] == "battery" else MAINS) * expected(tested["card"], tokens, held)


class Talk:
    """/usr/bin/llama-talk (its protocol is at the top of talk.cpp), with the model in its memory."""

    def __init__(self, path, card=False, power="", n=0):
        self.card, self.power, self.errors = card, power, tempfile.TemporaryFile()
        more = ["-b", "512", "-k", (of(path) or OFFERED[0]).keep] if card else []
        try:
            self.process = subprocess.Popen(["/usr/bin/llama-talk", "-m", path, "-t", str(n or threads()), *more], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                            stderr=self.errors, env=environment(card, power))
        except OSError as e:
            self.errors.close()
            raise Broken(e.strerror or str(e)) from None

    def alive(self):
        return self.process.poll() is None

    def line(self):
        said = self.process.stdout.readline()
        if not said:
            self.process.wait()
            self.errors.seek(0)
            raise Broken(failure(self.errors.read().decode(errors="replace")))
        said = json.loads(said)
        if "error" in said and said["error"] != "too-long":
            raise Broken(str(said["error"]))
        return said

    def write(self, line):
        try:
            self.process.stdin.write(json.dumps(line).encode() + b"\n")
            self.process.stdin.flush()
        except (OSError, ValueError):
            pass     # (it has ended: `line` says so)

    def close(self):
        """Ends the program, which gives the model's memory back."""
        self.process.kill()
        self.process.wait()
        for f in (self.process.stdin, self.process.stdout, self.errors):
            try:
                f.close()
            except OSError:
                pass


def test(path, on, say, stopped, begun):
    """Times the model by the processor and, where programs have one, by the graphics card, and keeps what it finds: under half
    a minute on most computers. `say` is told what goes on; `begun` is given each program as it starts, and closes the one
    before (they would not both fit in memory): the last is left running. None if it was stopped. Raises Broken if the
    model does not run at all.

    Both read the same long mixed text and answer the same question about it. A card that gives other words than the
    processor is not used: some shaders spoil some models (ADR 0167)."""
    with open(__file__, encoding="utf-8") as f:
        text = f"{f.read()[:5000]}\n{OTHERS}\n"

    def by(card, tokens, seconds):
        say(f"Testing how fast the model is here, by the {'graphics card' if card else 'processor'}: under a minute in all, once...")
        from_ = time.monotonic()
        talk = Talk(path, card, on["power"], on["threads"])
        begun(talk)
        if stopped():
            raise Broken
        talk.line()
        start = time.monotonic() - from_
        talk.write({"measure": {"text": text, "question": QUESTION, "tokens": tokens, "seconds": seconds}})
        m = talk.line()["measured"]
        # (A card's first piece takes the longer for its programs' being made: part of starting.)
        return m, [m["read"], m["write"], start + (m["first"] if card else 0)]
    if stopped():
        return None
    try:
        m, slow = by(False, 0, SECONDS)
        fast, no = None, ""
        if not no_card(on["card"]):
            try:
                other, fast = by(True, m["tokens"], 2 * SECONDS)
                if other["tokens"] < m["tokens"]:
                    no = "it is much slower than the processor here"
                elif other["words"].split()[:8] != m["words"].split()[:8]:
                    no = "it gives other words than the processor with this model"
            except Broken as e:
                no = f"it failed{f': {e}' if str(e) else ''}"
    except Broken:
        if stopped():
            return None
        raise
    if stopped():
        return None
    tested = {"on": on, "at": int(time.time()), "processor": slow, "card": fast, "no": no}
    keep(tested)
    return tested


def described(tested, want=""):
    """What is used here, why, and the figures, in plain sentences."""
    if not tested:
        return (["Uses the processor, as you chose. How fast it is here has not been tested yet."] if want == "processor" else
                ["How fast it is here is tested at your first question: under a minute, once.", "The faster is then used, the processor or the graphics card."])
    on, slow, fast = tested["on"], tested["processor"], tested["card"]
    use, why, name = decide(tested, want), no_card(on["card"]), card_name(on["card"])
    card = "the graphics card" + (f" ({name})" if name else "")
    times = expected(slow) / expected(fast) if fast else 0
    ratio = f"{max(times, 1 / times):.1f}".removesuffix(".0") if fast else ""
    chosen = ", as you chose" if want == ("card" if use else "processor") else ""
    if tested["no"]:
        out = [f"Uses the processor{chosen}. {card[0].upper()}{card[1:]} was tried and is not used: {tested['no']}."]
    elif why:
        out = [f"Uses the processor{chosen}.", "The graphics card was not tried: programs may not use it. The tick is in Configure, System, Graphics card."
               if "the tick" in why else f"The graphics card was not tried: {why}."]
    elif ratio == "1":
        out = [f"Uses {card if use else 'the processor'}{chosen}: {'the processor' if use else card} is about as fast here."]
    elif use:
        out = [f"Uses {card}{chosen}: {ratio} times {'faster' if times > 1 else 'slower'} than the processor here."]
    elif times > 1:
        out = [f"Uses the processor{chosen}: {card} is {ratio} times faster here."]
        if not chosen:
            out.append("On battery the graphics card is used only if it is at least twice as fast." if on["power"] == "battery" else "The difference is too small to matter.")
    else:
        out = [f"Uses the processor{chosen}: {ratio} times faster than {card} here."]
    if fast and on["power"] == "battery":
        out.append("On battery the browser is asked for the graphics card that uses less power. Which one it gives is its own choice.")
    if want == "card" and not use:
        out.insert(0, "You chose the graphics card, but it cannot be used.")
    # (A token is about three quarters of a word.)
    figures = lambda r: f"reads {max(1, round(r[0] * 0.75)):,} words a second and writes {max(1, round(r[1] * 0.75)):,}"
    out.append(f"The processor {figures(slow)}{f'; the graphics card {figures(fast)}' if fast else ''}.")
    took = expected(fast if use else slow)
    if took > SLOW:
        out.append(f"That is slow: a page read and answered takes about {max(2, round(took / 60))} minutes. {'The smaller model, a' if (of(on.get('model', [''])[0]) or OFFERED[0]).choice else 'A'} company's model, or a server of yours, answers sooner.")
    out.append(f"Tested on {time.strftime('%d %b %Y', time.localtime(tested['at']))}, "
               f"{'on battery' if on['power'] == 'battery' else 'on mains' if on['power'] else 'on mains or battery: this browser does not say'}. Kept in this browser alone.")
    return out
