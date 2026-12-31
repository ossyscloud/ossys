"""ossys.localmodels: the language models offered to run inside OSSys, for ossys.localmodel: what each is, and whether this browser
gives a program the memory it takes. (Why these, and what was measured of each: the note of 30 December 2026 on ADR 0174.)"""
import os
import subprocess
import sys

MODELS = "/var/cache/models"  # where: the browser's own storage, not /home, which may be in Dropbox (ADR 0165)
APACHE = "Apache-2.0: anyone may use it, for any purpose"
UNSURE = " It can be wrong, and cannot use your files."
ACTS = " It can be wrong. In Angus it can look in folders, read files and open things, when you ask."


class Model:
    """One of the models offered. `keep`: which of its tensors stay on the processor when a graphics card has the rest, as a pattern
    (llama.cpp's WebGPU shaders multiply matrices in 16-bit numbers, the greatest 65,504: what a model multiplies has to be measured,
    over many texts, before a card can be trusted with it, ADR 0167); "" where nothing need. `needs`: MiB measured while it answers,
    8,192 tokens held. `converted`: who made the file, where not the maker. `plain`: put by `ask` as it always was, without a
    system message and without the template's own. `acts`: whether Angus lets it look in folders, read files and open things (ADR 0194: those that did well enough)."""

    def __init__(self, choice, title, maker, about, line, repo, commit, file, size, sha256, memory, needs, keep="", converted="", plain=False, acts=False):
        self.choice, self.title, self.maker, self.line, self.size, self.sha256 = choice, title, maker, line + (ACTS if acts else UNSURE), size, sha256
        self.memory, self.needs, self.keep, self.converted, self.plain = memory, needs, keep, converted, plain
        self.name, self.url = file, f"https://huggingface.co/{repo}/resolve/{commit}/{file}"
        self.path, self.gb = f"{MODELS}/{file}", f"{size / 1e9:.2f} GB".replace("0 GB", " GB")
        self.by = f"made by {maker}{f'; the file converted by {converted}' if converted else ''}"
        self.about, self.acts = about, acts

    @property
    def facts(self):
        """What the user is told before it is downloaded."""
        why = refusal(self)
        return [("Model", f"{self.title}, {self.by} ({self.about})"),
                ("Good for", self.line),
                ("Licence", APACHE),
                ("Size", f"{self.gb} to download, once, from huggingface.co"),
                ("Memory", f"{self.memory} while it answers"),
                ("Kept in", f"{MODELS}, which is this browser's own storage on this computer, not your home folder"),
                *([("Not here", f"it cannot run in this browser: {why}")] if why else [])]

    def here(self):
        return os.path.exists(self.path)


# (Granite: why no larger: ADR 0176. What goes into the products kept back is up to 176,000 and 41,000 in the first, 26,500
# in the second, whose result is 38,600: too near. The greatest in any product of the others: 127, 4,606, 187, 1,446 and 2,174.)
OFFERED = [
    Model("", "Granite 4.0 1B", "IBM", "1.6 billion parameters; English and eleven other languages",
          "Quick: right for short questions and for rewording or summing up a text. It often gets sums, dates and reasoning wrong.",
          "ibm-granite/granite-4.0-1b-GGUF", "638f3dd95f5183fadecdc7b57064b5f7eb6f8b87", "granite-4.0-1b-Q4_K_M.gguf",
          1023645440, "22ec0f9cc99a90185312de3c882c84e7bd6789bdd050389844380a01a831d7f1", "1.5 to 2 GB", 1750, r"blk\.(4|39)\.ffn_down", plain=True),
    Model("larger", "Granite 4.1 3B", "IBM", "3.4 billion parameters; English and eleven other languages",
          "Better than Granite 4.0 1B at sums, dates and reasoning, and about half as fast.",
          "ibm-granite/granite-4.1-3b-GGUF", "ab4701481089b58a082ef63cc1cee738887293ff", "granite-4.1-3b-Q4_K_M.gguf",
          2099501664, "662b0626cd58f443baea23559b469df6576a81d349649c59413b36a9fb32eb29", "2.5 to 3 GB", 2800, r"blk\.6\.ffn_down", plain=True, acts=True),
    Model("qwen3.5-2b", "Qwen3.5 2B", "Alibaba's Qwen team", "2 billion parameters; many languages",
          "Quick and light: good for short questions and rewording, weak at programming.",
          "unsloth/Qwen3.5-2B-GGUF", "f6d5376be1edb4d416d56da11e5397a961aca8ae", "Qwen3.5-2B-Q4_K_M.gguf",
          1280835840, "aaf42c8b7c3cab2bf3d69c355048d4a0ee9973d48f16c731c0520ee914699223", "1.7 to 2 GB", 1700, converted="Unsloth"),
    Model("minicpm5-2b", "MiniCPM5 2B", "OpenBMB", "2 billion parameters; English and Chinese above all",
          "Better at sums and reasoning than its size suggests, and quicker than Granite 4.1 3B. Weak in languages other than English and Chinese.",
          "openbmb/MiniCPM5-2B-GGUF", "8ad02b786ab81e33d465e1c80562640c55ab2877", "MiniCPM5-2B-Q4_K_M.gguf",
          1561318368, "ec2d5801640099e97d8d7e8003ad4d81f336e757811f03a26173dddf386602fd", "1.9 to 2.5 GB", 1990),
    Model("qwen3.5-4b", "Qwen3.5 4B", "Alibaba's Qwen team", "4 billion parameters; many languages",
          "The most careful answers of these. It reads a little slower than Granite 4.1 3B.",
          "unsloth/Qwen3.5-4B-GGUF", "e87f176479d0855a907a41277aca2f8ee7a09523", "Qwen3.5-4B-Q4_K_M.gguf",
          2740937888, "00fe7986ff5f6b463e62455821146049db6f9313603938a70800d1fb69ef11a4", "3.3 to 4 GB", 3340, converted="Unsloth", acts=True),
    Model("gemma-4-e2b", "Gemma 4 E2B", "Google DeepMind", "2 billion parameters at work at a time; many languages",
          "Reads long texts the fastest of these by far.",
          "ggml-org/gemma-4-E2B-it-GGUF", "2a8538c2e2d4687953a86c422c7c623cfd022880", "gemma-4-E2B-it-Q4_0.gguf",
          2841481184, "8e30dff3ac4c8434c49a7036fa15564bdbb6044e42bf04550bf1a096ad7e6a52", "3.1 to 4 GB", 3150, converted="the makers of llama.cpp"),
    Model("ministral-3-3b", "Ministral 3 3B", "Mistral AI", "3 billion parameters; many languages",
          "About as good and as fast as Granite 4.1 3B, from another maker.",
          "mistralai/Ministral-3-3B-Instruct-2512-GGUF", "eb599d408350ea2bb60452cb86be7c7b2fc28227", "Ministral-3-3B-Instruct-2512-Q4_K_M.gguf",
          2147023008, "9ed150d4367e68df0ac8e1540f6ddc65b42d0ee26378329d1ecbca60f93fc5f8", "2.7 to 3 GB", 3030),
]

# Asked for 64 MiB at a time and never written to, so that the browser sets it aside at most; given back as this ends.
PROBE = """import mmap, sys
want, held = int(sys.argv[1]), []
try:
    while len(held) * 64 < want:
        held.append(mmap.mmap(-1, 64 << 20, flags=mmap.MAP_PRIVATE | mmap.MAP_ANONYMOUS))
except (MemoryError, OSError):
    pass
print(len(held) * 64)"""
given = {}


def refusal(model):
    """Why `model` cannot run in this browser as things are, "" if nothing is known against it. Asked before it is downloaded: a program
    is started that asks for the memory the model takes. (A phone's browser may promise it and end the page later: nothing tells that.)"""
    if given.get(model.needs):
        return ""
    try:
        got = int(subprocess.run([sys.executable or "/bin/python", "-c", PROBE, str(model.needs)], stdin=subprocess.DEVNULL, capture_output=True, text=True).stdout or 0)
    except (OSError, ValueError):
        got = 0
    if got >= model.needs:
        given[model.needs] = True
        return ""
    return (f"{model.title} needs {model.needs / 1024:.1f} GB of memory, and this browser gives a program only {got / 1024:.1f} GB now. "
            "Close some programs or tabs, or choose a model that needs less in Configure, Angus")


def less(path):
    """Whether one of the models needs less memory than the one at `path`."""
    here = next((m for m in OFFERED if m.name == os.path.basename(path)), OFFERED[0])
    return any(m.needs < here.needs for m in OFFERED)
