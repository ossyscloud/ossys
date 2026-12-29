"""ossys.localmodel: the language model that runs inside OSSys: where it is kept and how it is downloaded (ADR 0165).
/bin/ask and !Angus share it."""
import hashlib
import os

MODELS = "/var/cache/models"  # the browser's own storage, not /home, which may be in Dropbox (ADR 0165)
NAME = "granite-4.0-1b-Q4_K_M.gguf"
PATH = f"{MODELS}/{NAME}"
URL = "https://huggingface.co/ibm-granite/granite-4.0-1b-GGUF/resolve/638f3dd95f5183fadecdc7b57064b5f7eb6f8b87/" + NAME
SIZE = 1023645440
SHA256 = "22ec0f9cc99a90185312de3c882c84e7bd6789bdd050389844380a01a831d7f1"
FACTS = [("Model", "Granite 4.0 1B, made by IBM (1.6 billion parameters; English and eleven other languages)"),
         ("Licence", "Apache-2.0: anyone may use it, for any purpose"),
         ("Size", "1.02 GB to download, once, from huggingface.co"),
         ("Kept in", f"{MODELS}, which is this browser's own storage on this computer, not your home folder")]


def threads():
    """How many threads to use: half the processors, since two are often one core (the threads wait for each other by
    spinning, so more than there are cores free are slower)."""
    return max(1, min(8, (os.cpu_count() or 2) // 2))


def download(progress, stopped=lambda: False):
    """Downloads the model, calling `progress` with each new hundredth. An OSError says why not; what came is then deleted."""
    from . import net
    part = PATH + ".part"
    try:
        os.listdir(MODELS)
        room = os.statvfs(MODELS)
        if room.f_bavail * room.f_frsize < SIZE * 1.05:
            raise OSError(f"the browser allows this site only {room.f_bavail * room.f_frsize / 1e9:.1f} GB more; the model needs 1.1 GB")
        digest, done, shown = hashlib.sha256(), 0, -1
        with net.urlopen(URL) as answer, open(part, "wb") as file:
            while piece := answer.read(1 << 18):
                if stopped():
                    raise OSError("it was stopped")
                file.write(piece)
                digest.update(piece)
                done += len(piece)
                if done * 100 // SIZE != shown:
                    shown = done * 100 // SIZE
                    progress(shown)
        if done != SIZE or digest.hexdigest() != SHA256:
            raise OSError("what came is not the model expected, or not all of it")
        os.rename(part, PATH)
    finally:
        if os.path.exists(part):
            os.remove(part)
