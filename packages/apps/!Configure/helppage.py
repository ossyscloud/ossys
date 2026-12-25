"""The help pages in /apps/Docs (plain HTML, packages/apps/Docs): one opened in Browse, as a double-click on it in the
Filer opens it (Browse claims html). The Storage section's and the Network section's Tunnel part's Help buttons."""

import subprocess

from ossys import wimp

DOCS = "/apps/Docs"


def open_page(name):
    """Shows /apps/Docs/<name>: in the Browse that is running, or a Browse started for it."""
    path = f"{DOCS}/{name}"
    try:
        if wimp.offer_file(path, "html"):
            return
    except Exception:  # (no Wimp to ask: Browse is started all the same)
        pass
    subprocess.Popen(["/bin/browse", path], start_new_session=True)
