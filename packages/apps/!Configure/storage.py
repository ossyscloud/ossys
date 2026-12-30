"""The Storage section's pane: what is mounted where.

Three parts, each with its own buttons beside what they act on (none at the pane's foot, so Return presses nothing).
Home: where /home is kept, in memory (lost on reload), in the user's Dropbox (its folder Apps/OSSys), Google Drive (its
folder OSSys) or OneDrive (its folder Apps/OSSys), an S3-compatible bucket (its settings and key asked in a window of
their own, Bucket: tested by CloudFS, `test-keys` and `use-keys`, the secret kept by the page in this browser alone), or in a host folder (Chromium only: other browsers cannot keep a folder
between visits), and at the part's end how it stands, with Disconnect, Connect, and Reconnect (when a token or the
browser's permission has lapsed). Files made in /home before it was connected are told of there while any is not in the
storage, with a button that saves them to it. Other folders: a list of the further folders mounted at paths of the user's, each a memory
volume of its own, a folder of a cloud provider (whichever holds /home, if any: a Google Drive folder at /home/abc while
/home is in Dropbox), a host folder (read only, or read and write), or a directory on an SSH server (served by sshfs,
which CloudFS starts for it: its server, user, port and directory); under it the one chosen, with what may be done to
it: Disconnect (it stays in the list, not mounted, until connected again: also "Disconnect" on its menu in the Filer),
Connect (one disconnected; a host folder the browser wants allowed again after a reload; or one whose provider this
browser has not connected, or that wants connecting again: `connect-folders`, its own page in a window; /home stays as it
is; an SSH folder that could not connect, or whose connection ended: `connect-folders("ssh")`, sshfs started again) and Remove (disconnected, and out of the list). Add a folder: its one button, which opens a window; the Filer's
"Mount..." opens it too, for the directory shown (`asked`).

Home's files are CloudFS's, asked through ossys:fs/cloud: `connect` (the page then does the connecting: the provider's
own page in a window of the browser's, or the browser's folder chooser), `disconnect` (what waits is saved first, then
/home is the memory volume again) and `status`. CloudFS keeps the read-only options system.home ("<provider> <state>
<pending>") and system.home-offers (what may be offered here for /home: the gate's word for the user, the app keys set,
the browser; then `+<id>` for each cloud provider a folder may be of) up to date, and the pane watches them, so it shows each change.

The further folders are the stored option storage.folders, one to a line (FOLDERS_OPTION in
packages/abi/src/cloud-files.ts): this pane changes it; the page hands the list to CloudFS, which mounts each and says
how each stands in the read-only option system.folders, which the pane watches. A host folder is chosen by the
browser's chooser (choose-from-host "mount"), and kept by the page under a number, which is what the list holds.

KINDS is the section's half of the one table of kinds of storage (STORAGE_KINDS in packages/abi/src/cloud-files.ts):
adding one is a line here, beside its entry there, its way of connecting on the page and its filing system.
"""

import gc
import json
import os
import subprocess

import ossys
from ossys import wimp

import helppage
from wrapped import wrapped

HOME, OFFERS = "system.home", "system.home-offers"
# A bucket's settings but its secret key (JSON), so that the window asks only for the key again; a stored option, so in
# $CHOICES/Boot.json. The secret key never goes in an option.
S3_OPTION = "storage.s3"
# Which cloud providers keep the changes they cannot take now in this browser, and send them later (ADR 0102): words
# "+dropbox" or "-s3"; unsaid, an S3-compatible bucket does and the others do not (KEEP_WAITING_OPTION in cloud-files.ts).
KEEP_OPTION = "storage.keep-waiting"
KEEPS_FIRST = ("s3",)


def keeps_waiting(text, provider):
    words = text.split()
    return True if f"+{provider}" in words else False if f"-{provider}" in words else provider in KEEPS_FIRST


def keep_text(text, provider, on):
    words = [w for w in text.split() if w not in (f"+{provider}", f"-{provider}")]
    if on != (provider in KEEPS_FIRST):
        words.append(f"{'+' if on else '-'}{provider}")
    return " ".join(words)
FOLDERS, FOLDER_STATES = "storage.folders", "system.folders"

# id: (as the user sees it as Home, what /home is then, why it is not offered when it is not, as a kind of folder)
KINDS = {
    "memory": ("Memory only", "Your files are kept in memory: they are lost when the page is reloaded.", "", "Memory"),
    "dropbox": ("Dropbox", "Your files are kept in the folder Apps/OSSys in your Dropbox, the same in every browser you connect. "
                "Connect opens Dropbox's own page in a new window.",
                "Dropbox: this OSSys is not set up for it, or your account keeps its files elsewhere.", "Dropbox folder"),
    "gdrive": ("Google Drive", "Your files are kept in the folder OSSys at the top of your Google Drive, the same in every browser you connect. "
               "OSSys sees only the files it made there. Connect opens Google's own page in a new window.",
               "Google Drive: this OSSys is not set up for it, or your account keeps its files elsewhere.", "Google Drive folder"),
    "onedrive": ("OneDrive", "Your files are kept in the folder Apps/OSSys in your OneDrive (Microsoft 365, or a personal account), the same in "
                 "every browser you connect. Microsoft asks for it to be connected again once a day. Connect opens Microsoft's own page in a new window.",
                 "OneDrive: this OSSys is not set up for it, or your account keeps its files elsewhere.", "OneDrive folder"),
    "s3": ("S3-compatible bucket", "Your files are kept in a bucket of an S3-compatible store (Backblaze B2, Cloudflare R2, Amazon S3, Wasabi...), "
           "the same in every browser you connect; nothing is shared and no history is kept. Connect asks for the bucket and its key.",
           "", "S3 bucket folder"),
    "folder": ("A host folder", "Your files are kept in a folder on this computer that you choose. "
               "At the next visit the browser may ask you to allow it again.",
               "A host folder: only Chrome, Edge and other Chromium browsers can keep one between visits.", "Host folder"),
    # (Never Home: a folder only, served by sshfs, which CloudFS starts for it.)
    "ssh": ("SSH", "", "", "SSH folder"),
}
PROVIDERS = KINDS
# Each kind's help page in /apps/Docs (helppage.py): Home's Help opens the one chosen in Keep Home in; the Add a folder
# part's Help opens the overview, Storage.html.
HELP_PAGES = {"memory": "Memory.html", "dropbox": "Dropbox.html", "gdrive": "GoogleDrive.html", "onedrive": "OneDrive.html",
              "s3": "S3.html", "folder": "HostFolder.html", "ssh": "SSHFolder.html"}
# The cloud providers: connected by their own pages (or, KEYED, by keys typed here); a folder of one may be mounted whatever holds /home.
CLOUDS = ("dropbox", "gdrive", "onedrive", "s3")
KEYED = ("s3",)
CONNECTED = ("online", "offline", "connecting", "reconnect")
# Top-level names that are the system's (SYSTEM_TOPS in packages/abi/src/cloud-files.ts).
SYSTEM_TOPS = {"apps", "bin", "boot", "dev", "etc", "host", "lib", "lib64", "opt", "proc", "root", "run", "sbin", "srv", "sys", "tmp", "usr", "var"}
# What the Add window offers, as (shown, kind, writable).
ADD_KINDS = [("Memory", "memory", True), ("Host folder, read and write", "folder", True), ("Host folder, read only", "folder", False),
             ("Dropbox folder", "dropbox", True), ("Google Drive folder", "gdrive", True), ("OneDrive folder", "onedrive", True), ("S3 bucket folder", "s3", True),
             ("SSH folder, read and write", "ssh", True), ("SSH folder, read only", "ssh", False)]


# The bucket window's presets: (id, as shown, endpoint pattern, region, addressing, how its CORS rule is set). The
# patterns are the providers' public ones ({region}, and R2's {account}); S3_PRESETS in packages/abi/src/s3.ts is the other half.
PRESETS = [
    ("b2", "Backblaze B2", "https://s3.{region}.backblazeb2.com", "us-west-004", "path",
     "In Backblaze's web pages: the bucket's CORS Rules, custom rules: paste this. (Or: b2 bucket update --cors-rules '<this>' <bucket>.)"),
    ("r2", "Cloudflare R2", "https://{account}.r2.cloudflarestorage.com", "auto", "path",
     "In Cloudflare's dashboard: R2, the bucket, Settings, CORS Policy, Edit: paste this."),
    ("aws", "Amazon S3", "https://s3.{region}.amazonaws.com", "us-east-1", "virtual",
     "In the AWS console: S3, the bucket, Permissions, Cross-origin resource sharing (CORS), Edit: paste this."),
    ("wasabi", "Wasabi", "https://s3.{region}.wasabisys.com", "us-east-1", "path",
     "With an S3 tool: aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'."),
    ("hetzner", "Hetzner", "https://{region}.your-objectstorage.com", "fsn1", "virtual",
     "With an S3 tool: aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'."),
    ("scaleway", "Scaleway", "https://s3.{region}.scw.cloud", "fr-par", "virtual",
     "With an S3 tool: aws s3api put-bucket-cors --endpoint-url <endpoint> --bucket <bucket> --cors-configuration '{\"CORSRules\": <this>}'."),
    ("other", "Other", "", "us-east-1", "path", "As your provider says, as an S3 CORS configuration (put-bucket-cors)."),
]
STYLES = [("path", "Path (https://host/bucket)"), ("virtual", "Virtual-hosted (https://bucket.host)")]


def name_of(provider):
    return KINDS.get(provider, (provider,))[0]


def parse_folders(text):
    """The further folders as the option holds them: dicts of path, kind, source, writable, name."""
    out = []
    for line in text.split("\n"):
        words = (line.split("\t") + ["", "", "", "rw", "", ""])[:6]
        if words[0] and words[1] in KINDS:
            out.append({"path": words[0], "kind": words[1], "source": words[2], "writable": words[3] != "ro", "name": words[4], "off": words[5] == "off"})
    return out


def format_folders(folders):
    return "\n".join("\t".join([f["path"], f["kind"], f["source"], "rw" if f["writable"] else "ro", f["name"]] + (["off"] if f.get("off") else [])) for f in folders)


def ssh_source(host, user, port, directory):
    """An SSH folder's source, "[user@]host:port:dir" (parseSshSource in packages/abi/src/cloud-files.ts), and why not ("" if it may be)."""
    host, user, port, directory = host.strip(), user.strip(), port.strip(), directory.strip()
    if not host:
        return "", "the server's name, please"
    if ":" in host and not host.startswith("["):
        host = f"[{host}]"
    bad = set(" \t\n\"'\\")
    if host.startswith("-") or user.startswith("-") or "@" in host + user or bad & set(host + user) or ("[" not in host and ":" in host):
        return "", "a server's name and a user's, plain, please"
    if port and not (port.isdigit() and 0 < int(port) < 65536):
        return "", "a port is a number, such as 22"
    if "\t" in directory or "\n" in directory:
        return "", "a directory of plain names, please"
    return f"{user + '@' if user else ''}{host}:{port}:{directory}", ""


def ssh_shown(source):
    """An SSH folder's source as the user writes it: user@host:dir (and the port, if one is given)."""
    target, _, rest = source.partition("]") if source.startswith("[") or "@[" in source else ("", "", source)
    head, _, rest = rest.partition(":")
    port, _, directory = rest.partition(":")
    where = f"{target}]{head}" if target else head
    return f"{where}:{directory}" + (f" (port {port})" if port else "")


def path_problem(path):
    """Why a folder may not be mounted at `path` as written ("" if it may): folderPathProblem's rules."""
    if not path.startswith("/"):
        return "a folder's path begins with /"
    parts = [p for p in path.split("/") if p]
    if not parts:
        return "/ is the system's"
    if any(p in (".", "..") or "\t" in p or "\n" in p for p in parts):
        return "a path of plain names, please"
    if path != "/" + "/".join(parts):
        return "write it as /" + "/".join(parts)
    if parts[0] in SYSTEM_TOPS:
        return f"/{parts[0]} is the system's"
    if parts == ["home"]:
        return "/home itself is chosen above, as Home"
    if parts[0] == "home" and parts[1] == ".unsaved":
        return "/home/.unsaved is the system's"
    return ""


def mount_points():
    """Where something is mounted now (/etc/mtab, made up from FileSwitch's table)."""
    try:
        with open("/etc/mtab") as f:
            return {line.split()[1] for line in f if len(line.split()) > 1}
    except OSError:
        return set()


class Adder:
    """The Add a folder window: the kind, its source (a size, a folder of a cloud provider's, or a host folder chosen by the browser's
    chooser), and where it goes: the path typed, or the icon under it dragged to a directory viewer, which adds the folder
    there under the icon's name at once. `inside`: the directory it is to go in (the Filer's Mount...). `done(folder)` is
    told what to add."""

    def __init__(self, kinds, taken, done, inside=""):
        self.kinds = kinds          # what may be added here: entries of ADD_KINDS
        self.taken = taken          # paths already in the list
        self.done = done
        self.inside = inside
        self.kind = 0
        self.chosen = None          # a host folder chosen: (number, name)
        self.path_typed = False
        self.problem = ""
        self.win = None
        self.win = wimp.create_form("Add a folder", self.controls())

    def id(self):
        return self.win.id()

    def values(self):
        return dict(self.win.get_values())

    def default_path(self):
        shown, kind, _ = self.kinds[self.kind]
        if kind == "folder":
            name = self.chosen[1] if self.chosen else ""
        elif kind in CLOUDS:
            name = next((p for p in reversed(self.values().get("within", "").split("/")) if p), "") if self.win is not None else ""
        elif kind == "ssh":
            v = self.values() if self.win is not None else {}
            name = next((p for p in reversed(v.get("directory", "").split("/")) if p and p not in (".", "..", "~")), "") or v.get("host", "").strip(" []").replace(":", "_")
        else:
            name = "Memory"
        # (Nothing to name it by yet: the directory asked for alone, if one was.)
        return f"{(self.inside or '/home').rstrip('/')}/{name}" if name or self.inside else ""

    def place(self, path):
        """The controls that say where it goes: the path, or the icon to drag, over its name, the path's last. Either may be
        typed in, and the other follows."""
        return [{"kind": "field", "name": "path", "label": "Mounted at", "value": path},
                {"kind": "label", "name": "or", "label": "or drag this to a directory viewer, to add it there:"},
                {"kind": "sprite", "name": "drag", "value": "directory_mount", "options": ["drag", "leaf"]},
                {"kind": "field", "name": "leaf", "label": "Name", "value": path.rsplit("/", 1)[-1], "options": ["centre"]}]

    def controls(self, keep=None):
        keep = keep or {}
        shown, kind, writable = self.kinds[self.kind]
        out = [{"kind": "choice", "name": "kind", "label": "Kind", "value": shown, "options": [k[0] for k in self.kinds]}]
        if kind == "memory":
            out.append({"kind": "field", "name": "size", "label": "Size (k, m or g)", "value": keep.get("size", "256m")})
            out.append({"kind": "label", "name": "about", "options": ["wrap"], "label": "A volume in memory of its own: what is in it is lost when the page is reloaded."})
        elif kind == "ssh":
            out.append({"kind": "field", "name": "host", "label": "Server", "value": keep.get("host", "")})
            out.append({"kind": "field", "name": "user", "label": "User (blank: as ~/.ssh/config says)", "value": keep.get("user", "")})
            out.append({"kind": "field", "name": "port", "label": "Port (blank: 22)", "value": keep.get("port", "")})
            out.append({"kind": "field", "name": "directory", "label": "Directory there (blank: home)", "value": keep.get("directory", "")})
            out.append({"kind": "label", "name": "about", "options": ["wrap"], "label": "Reached by ssh, with your keys in ~/.ssh and ~/.ssh/config; a password "
                        "is asked in a box each time it connects, and never kept. Read " + ("and written there." if writable else "only.")})
        elif kind in CLOUDS:
            out.append({"kind": "field", "name": "within", "label": f"Folder in {name_of(kind)}", "value": keep.get("within", "")})
            out.append({"kind": "label", "name": "about", "options": ["wrap"], "label": (f"Within the bucket (and its folder, if one was given), made if it is not. " if kind in KEYED else f"Within OSSys's folder there, and made if it is not. ")
                        + f"If {name_of(kind)} is not connected here yet, press Connect in the list afterwards."})
        else:
            out.append({"kind": "display", "name": "chosen", "label": "Host folder", "value": self.chosen[1] if self.chosen else "None chosen"})
            out.append({"kind": "button", "name": "choose", "label": "Choose...", "options": ["here"]})
            out.append({"kind": "label", "name": "about", "options": ["wrap"], "label": "Read " + ("and written there." if writable else "only.") + " The browser may ask you to allow it again at a later visit."})
        out += self.place(keep.get("path", "") if self.path_typed else self.default_path())
        if self.problem:
            out.append({"kind": "label", "name": "problem", "options": ["wrap"], "label": f"Not added: {self.problem}."})
        out.append({"kind": "button", "name": "cancel", "label": "Cancel"})
        out.append({"kind": "button", "name": "add", "label": "Add"})
        return out

    def redo(self):
        wimp.set_controls(self.win, self.controls(self.values()))

    def add(self, dropped=""):
        """Adds what the window says, at the path typed or where the icon was `dropped`. Why not, or ""."""
        shown, kind, writable = self.kinds[self.kind]
        v = self.values()
        path = dropped or v.get("path", "").strip()
        folder = {"path": path, "kind": kind, "source": "", "writable": writable, "name": ""}
        if kind == "memory":
            size = v.get("size", "").strip().lower() or "256m"
            if not size.rstrip("kmg").isdigit():
                return "a size such as 256m or 1g, please"
            folder["source"] = size
        elif kind in CLOUDS:
            inside = "/".join(p for p in v.get("within", "").split("/") if p and p not in (".", ".."))
            if not inside:
                return f"the folder in {name_of(kind)}, please"
            folder["source"] = "/" + inside
        elif kind == "ssh":
            folder["source"], why = ssh_source(v.get("host", ""), v.get("user", ""), v.get("port", ""), v.get("directory", ""))
            if why:
                return why
        else:
            if not self.chosen:
                return "a host folder: Choose..."
            folder["source"], folder["name"] = self.chosen
        if path.endswith("/"):
            return "the folder's name, please"
        why = path_problem(path)
        if why:
            return why
        if path in self.taken:
            return f"{path} is in the list already"
        if path in mount_points():
            return f"something is already mounted at {path}"
        # (A folder is mounted at a new name: over a directory that is there, what it holds would be hidden.)
        if os.path.lexists(path):
            return f"{path} is there already: a folder is mounted at a name not yet used"
        self.done(folder)
        return ""

    def handle(self, event):
        """Takes what is for this window: True if it did. "closed" when it is to close."""
        kind, target = event["kind"], event["target"]
        if kind == "host-chosen" and self.kinds[self.kind][1] == "folder":
            # "folder:<number>:<name>": the page keeps the folder's handle by that number.
            first = event["text"].split("\n")[0]
            if first.startswith("folder:"):
                number, _, name = first[7:].partition(":")
                self.chosen = (number, name)
                self.redo()
            return True
        if target != self.id():
            return False
        if kind == "form-changed" and event["text"] == "kind":
            shown = self.values().get("kind", "")
            self.kind = next((i for i, k in enumerate(self.kinds) if k[0] == shown), self.kind)
            self.problem = ""
            self.redo()
        elif kind == "form-changed" and event["text"] == "path":
            # (The icon's name is the path's last; the field typed in is left to the typing. And the other way about, below.)
            self.path_typed = True
            self.win.update_controls([wimp._control(self.place(self.values().get("path", ""))[-1])])
        elif kind == "form-changed" and event["text"] == "leaf":
            v = self.values()
            into = v.get("path", "").rpartition("/")[0] or ("" if v.get("path", "").startswith("/") else (self.inside or "/home").rstrip("/"))
            self.path_typed = True
            self.win.update_controls([wimp._control(self.place(f"{into}/{v.get('leaf', '').strip()}")[0])])
        elif kind == "form-changed" and event["text"] in ("within", "host", "directory") and not self.path_typed:
            self.win.update_controls([wimp._control(c) for c in self.place(self.default_path())])
        elif kind == "form-button" and event["text"] == "choose":
            # The browser's folder chooser, within this click (else the page asks first).
            try:
                wimp._wimp().choose_from_host("mount-write" if self.kinds[self.kind][2] else "mount")
            except Exception as e:
                wimp.create_box("Message from Configure", f"A host folder cannot be chosen here: {e}")
        elif kind == "item-sent" and event["text"]:
            # The icon dragged to a viewer: the path it would have there. What refuses it is said in a box, since the
            # user is looking at the viewer, not here; the window stays, to be dragged from again.
            why = self.add(event["text"])
            if not why:
                return "closed"
            wimp.create_box("Message from Configure", f"Not added: {why}.")
        elif kind == "form-button" and event["text"] == "add":
            self.problem = self.add()
            if not self.problem:
                return "closed"
            self.redo()
        elif kind == "form-button" and event["text"] == "cancel":
            return "closed"
        return True

    def close(self):
        try:
            self.win.close()
        except Exception:
            pass


def forget():
    """Lets go of what is no longer referred to now (a secret key handed over), rather than whenever Python next would."""
    gc.collect()


class Bucket:
    """The S3-compatible bucket window: a preset that fills the endpoint and addressing, the region, bucket, a folder
    inside it, the key's id and secret, the CORS rule to add for this site with how, Test (what CloudFS finds, or exactly
    what is wrong), Help (/apps/Docs/S3.html) and Connect (tested again, then handed to the page, which keeps the secret in this browser alone, and
    connected: as Home, or for the S3 folders listed). `cloud` is ossys:fs/cloud; `done(why)` is told how it ended
    ("" connected). The secret is never kept here, nor written anywhere by this program."""

    def __init__(self, cloud, purpose, done):
        self.cloud, self.purpose, self.done = cloud, purpose, done
        try:
            kept = json.loads(wimp.get_option(S3_OPTION) or "{}")
        except ValueError:
            kept = {}
        self.preset = next((i for i, p in enumerate(PRESETS) if p[0] == kept.get("preset")), 0)
        self.result = ""
        p = PRESETS[self.preset]
        self.v = {"endpoint": kept.get("endpoint", self.filled(p, kept.get("region", p[3]), kept.get("account", ""))),
                  "region": kept.get("region", p[3]), "account": kept.get("account", ""), "bucket": kept.get("bucket", ""),
                  "prefix": kept.get("prefix", ""), "style": kept.get("style", p[4]), "keyId": kept.get("keyId", ""), "secret": ""}
        self.win = wimp.create_form("S3-compatible bucket", self.controls())

    def id(self):
        return self.win.id()

    @staticmethod
    def filled(p, region, account):
        return p[2].replace("{region}", region.strip()).replace("{account}", account.strip() or "<account id>")

    def cors(self):
        try:
            return json.dumps(json.loads(self.cloud.cors_rule("s3", PRESETS[self.preset][0])), separators=(", ", ": "))
        except Exception as e:  # (CloudFS not there yet)
            return f"(not known yet: {e})"

    def controls(self):
        p, v = PRESETS[self.preset], self.v
        out = [{"kind": "choice", "name": "preset", "label": "Provider", "value": p[1], "options": [x[1] for x in PRESETS]}]
        if p[0] == "r2":
            out.append({"kind": "field", "name": "account", "label": "Account id (R2)", "value": v["account"]})
        out += [
            {"kind": "field", "name": "endpoint", "label": "Endpoint", "value": v["endpoint"]},
            {"kind": "field", "name": "region", "label": "Region", "value": v["region"]},
            {"kind": "choice", "name": "style", "label": "Addressing", "value": dict(STYLES)[v["style"]], "options": [x[1] for x in STYLES]},
            {"kind": "field", "name": "bucket", "label": "Bucket", "value": v["bucket"]},
            {"kind": "field", "name": "prefix", "label": "Folder in it (blank: all of it)", "value": v["prefix"]},
            {"kind": "field", "name": "keyId", "label": "Access key id", "value": v["keyId"]},
            {"kind": "field", "name": "secret", "label": "Secret key", "value": v["secret"], "options": ["secret"]},
            {"kind": "label", "name": "key-about", "options": ["wrap"], "label": "Make a key limited to this one bucket (listing, reading, writing, deleting). "
             "The secret key is kept in this browser alone, never in your files or on the server: another browser asks for it again."},
        ]
        if p[0] == "b2":
            out.append({"kind": "label", "name": "b2-about", "options": ["wrap"], "label": "Backblaze keeps every version of a file by default, and each counts as stored: "
                        "in the bucket's Lifecycle Settings choose \"Keep only the last version of the file\". (OSSys cannot see or set this for you.)"})
        out += [
            {"kind": "label", "name": "cors-about", "options": ["wrap"], "label": "The bucket must allow this site (its CORS rule), or the browser reads none of its answers. " + p[5]},
            {"kind": "field", "name": "cors", "label": "CORS rule", "value": self.cors()},
        ]
        if self.result:
            out.append({"kind": "label", "name": "result", "options": ["wrap"], "label": self.result})
        # (Help first: Return presses the last button, Connect.)
        out += [{"kind": "button", "name": "help", "label": "Help"},
                {"kind": "button", "name": "cancel", "label": "Cancel"},
                {"kind": "button", "name": "test", "label": "Test"},
                {"kind": "button", "name": "connect", "label": "Connect"}]
        return out

    def take(self):
        """What the fields say now."""
        got = dict(self.win.get_values())
        for k in ("endpoint", "region", "account", "bucket", "prefix", "keyId", "secret"):
            if k in got:
                self.v[k] = got[k]
        if "style" in got:
            self.v["style"] = next((s for s, shown in STYLES if shown == got["style"]), self.v["style"])
        return got

    def settings(self):
        v = self.v
        return {"endpoint": v["endpoint"].strip(), "region": v["region"].strip(), "bucket": v["bucket"].strip(), "prefix": v["prefix"].strip(),
                "style": v["style"], "keyId": v["keyId"].strip(), "secret": v["secret"], "preset": PRESETS[self.preset][0]}

    def redo(self):
        wimp.set_controls(self.win, self.controls())

    def handle(self, event):
        """Takes what is for this window: True if it did; "closed" when it is to close."""
        kind, target = event["kind"], event["target"]
        if target != self.id():
            return False
        if kind == "form-changed" and event["text"] in ("preset", "region", "account"):
            got = self.take()
            if event["text"] == "preset":
                self.preset = next((i for i, p in enumerate(PRESETS) if p[1] == got.get("preset")), self.preset)
                p = PRESETS[self.preset]
                self.v["region"], self.v["style"] = p[3], p[4]
            p = PRESETS[self.preset]
            if p[2]:
                self.v["endpoint"] = self.filled(p, self.v["region"], self.v["account"])
            if event["text"] == "preset":
                self.result = ""
                self.redo()
            else:
                # (Typing the region or the account: the endpoint follows, the field typed in is left alone.)
                self.win.update_controls([wimp._control({"kind": "field", "name": "endpoint", "label": "Endpoint", "value": self.v["endpoint"]})])
        elif kind == "form-button" and event["text"] in ("test", "connect"):
            self.take()
            s = self.settings()
            if not s["secret"]:
                self.result = "The secret key, please (it is not kept here: type it each time)."
                self.redo()
                return True
            # The secret goes to CloudFS once, and is then forgotten here: the field is emptied at once (it is never sent
            # back to the window), and nothing of this program holds it, so that a suspended session, which keeps the
            # windows' fields (never a secret one's) and the programs' memory, cannot keep it either. (The Wimp does not
            # freeze a program given a secret: it is started again at the resume.)
            asked = json.dumps(s)
            s["secret"] = self.v["secret"] = ""
            try:
                if event["text"] == "test":
                    self.result = self.cloud.test_keys("s3", asked) + " (The secret key is not kept: type it again to Connect.)"
                else:
                    why = self.cloud.use_keys("s3", asked)
                    if not why:
                        del asked
                        forget()
                        kept = {k: s[k] for k in ("endpoint", "region", "bucket", "prefix", "style", "keyId", "preset")}
                        if self.v["account"]:
                            kept["account"] = self.v["account"].strip()
                        wimp.set_option(S3_OPTION, json.dumps(kept))
                        self.done("")
                        return "closed"
                    self.result = why
            except Exception as e:
                self.result = f"Storage cannot be asked now: {e}"
            asked = None
            forget()
            self.redo()
        elif kind == "form-button" and event["text"] == "help":
            helppage.open_page("S3.html")
        elif kind == "form-button" and event["text"] == "cancel":
            self.done("cancelled")
            return "closed"
        return True

    def close(self):
        self.v["secret"] = ""
        try:
            self.win.close()
        except Exception:
            pass


class Form:
    """The pane: its controls, and what its buttons do. `controls()` gives the form's controls; `attach(pane)` is
    told the window; `handle(event)` takes what is for it (True if it did); `close()` when it goes."""

    def __init__(self):
        self.pane = None
        self.cloud = None
        self.chosen = None
        self.shown = []
        self.adder = None
        self.bucket = None          # the S3-compatible bucket window, while it is open
        self.synced = {}            # Sync now's answer, by provider
        self.boxes = {}             # boxes asked here: id -> what to do with the button pressed
        self.selected = ""          # the path of the folder chosen in the list
        self.left = (None, 0)       # files not in the storage yet: for which /home, how many
        self.watch = wimp.watch_options([HOME, OFFERS, FOLDERS, FOLDER_STATES, KEEP_OPTION])

    # --- How it stands --------------------------------------------------------------------------------------

    def status(self):
        """CloudFS's status, or None while it is not there (it is loaded just after the first screen)."""
        try:
            if self.cloud is None:
                self.cloud = ossys.lookup("ossys:fs/cloud@0.5")
            return self.cloud.status()
        except Exception:  # (not loaded yet, or gone and loaded again: looked up afresh next time)
            self.cloud = None
            return None

    def offers(self):
        return [p for p in wimp.get_option(OFFERS).split() if p in KINDS] or ["memory"]

    def folder_offers(self):
        """The cloud providers a further folder may be of here ("+<id>" in the offers)."""
        return [w[1:] for w in wimp.get_option(OFFERS).split() if w.startswith("+") and w[1:] in CLOUDS]

    def now(self, s):
        """How /home stands, in a sentence."""
        if s is None:
            return "Now: not known yet (storage is starting)."
        state, provider, account, pending = s["state"], s["provider"], s["account"], s["pending"]
        who = f"{name_of(provider)}{', ' + account if account else ''}" if provider in CLOUDS else f"the host folder '{account}'"
        if state == "guest":
            return "Now: in memory. A guest has no storage of their own."
        if state == "unavailable":
            return "Now: in memory. No storage is set up for this OSSys."
        if state == "connecting":
            return f"Now: connecting {name_of(provider)}..."
        if state == "online":
            waits = "Everything is saved." if not pending else f"{pending} change{'s' if pending != 1 else ''} waiting to be saved."
            return f"Now: {who}: connected. {waits}"
        if state == "offline":
            return f"Now: {who}: offline. /home is the copy kept in this browser, read-only, until it can be reached."
        if state == "reconnect" and provider == "folder":
            return f"Now: in memory. The browser wants the host folder '{account}' allowed again: Reconnect."
        if state == "reconnect":
            return f"Now: {who} refuses the connection: Reconnect."
        return "Now: in memory."

    def folders(self):
        return parse_folders(wimp.get_option(FOLDERS))

    def states(self):
        """How each folder stands, as CloudFS says: path -> (state, why)."""
        out = {}
        for line in wimp.get_option(FOLDER_STATES).split("\n"):
            words = (line.split("\t") + ["", ""])[:3]
            if words[0]:
                out[words[0]] = (words[1], words[2])
        return out

    def described(self, f, state):
        if f["kind"] == "memory":
            what = f"a memory volume of {f['source'] or '256m'}"
        elif f["kind"] in CLOUDS:
            what = f"the {name_of(f['kind'])} folder {f['source']}"
        elif f["kind"] == "ssh":
            what = f"the SSH folder {ssh_shown(f['source'])}" + ("" if f["writable"] else ", read only")
        else:
            what = f"the host folder '{f['name']}'" + ("" if f["writable"] else ", read only")
        st, why = state or ("", "")
        how = {"mounted": "connected", "disconnected": "disconnected", "allow": "waits to be allowed again", "missing": "not in this browser: add it again here",
               "connecting": "connecting..." if f["kind"] == "ssh" else f"connecting {name_of(f['kind'])}...",
               "connect": f"not connected: {why}: Connect tries again" if f["kind"] == "ssh" else why,
               "reconnecting": f"reconnecting: {why}" if why else "reconnecting...",
               "refused": f"not connected: {why}"}.get(st, "starting")
        return f"{f['path']}: {what} ({how})."

    def unsaved(self, s, again=False):
        """How many files made in /home before it was connected are not in the storage (none over 999 counted)."""
        if not (s and s["unsaved"] and s["state"] == "online"):
            return 0
        which = (s["provider"], s["account"])
        if again or self.left[0] != which:
            n, top = 0, "/home/.unsaved"
            for at, _, files in os.walk(top):
                n += sum(not os.path.lexists(os.path.join("/home", os.path.relpath(os.path.join(at, f), top))) for f in files)
                if n > 999:
                    break
            self.left = (which, n)
        return self.left[1]

    def controls(self):
        """The form's controls, as they are shown."""
        self.shown = self.made()
        return self.shown

    def made(self):
        s = self.status()
        return wrapped(self.home_part(s) + self.later_part(s) + self.folders_part())

    def later_providers(self, s):
        """The cloud providers connected here, for /home or for folders: each has its choice and Sync now."""
        out = []
        if s and s["provider"] in CLOUDS and s["state"] in CONNECTED:
            out.append(s["provider"])
        for f in self.folders():
            if f["kind"] in CLOUDS and not f["off"] and f["kind"] not in out:
                out.append(f["kind"])
        return out

    def waiting(self, p):
        """What waits to be saved to `p`: (why, kept here, [(path, what)])."""
        try:
            text = self.cloud.waiting(p) if self.cloud is not None else ""
        except Exception:
            text = ""
        if not text:
            return None
        lines = [line.split("\t") for line in text.split("\n")]
        head = lines[0] + ["", ""]
        return head[0], head[1] == "kept", [(l[0], l[1] if len(l) > 1 else "") for l in lines[1:]]

    def later_part(self, s):
        """Changes the storage cannot take now: kept in this browser and sent later, by choice; Sync now."""
        ps = self.later_providers(s)
        if not ps:
            return []
        text = wimp.get_option(KEEP_OPTION)
        out = [{"kind": "heading", "name": "later-heading", "label": "Saving later"}]
        for p in ps:
            out.append({"kind": "tick", "name": f"keep-{p}", "label": f"Keep changes in this browser when {name_of(p)} cannot take them, and send them later",
                        "value": "on" if keeps_waiting(text, p) else "off"})
            w = self.waiting(p)
            if w:
                why, kept, items = w
                what = {"new": "new", "changed": "changed", "delete": "to delete", "folder": "new folder"}
                listed = ", ".join(f"{path} ({what.get(k, k)})" for path, k in items[:8]) + (f", and {len(items) - 8} more" if len(items) > 8 else "")
                where = "kept in this browser, sent by themselves when it takes them (only here until then: clearing this browser's data loses them)" if kept else "in this page alone: keep it open until they are saved"
                n = len(items)
                out.append({"kind": "label", "name": f"waiting-{p}", "options": ["wrap"],
                            "label": f"{n} change{'s' if n != 1 else ''} waiting for {name_of(p)}{' (' + why + ')' if why else ''}: {where}. {listed}."})
            if self.synced.get(p):
                out.append({"kind": "label", "name": f"synced-{p}", "options": ["wrap"], "label": self.synced[p]})
            out.append({"kind": "button", "name": f"sync-{p}", "label": f"Sync now ({name_of(p)})" if len(ps) > 1 else "Sync now", "options": ["here"]})
            if w:
                out.append({"kind": "button", "name": f"discard-{p}", "label": "Discard waiting changes", "options": ["here"]})
        return out

    def set_keep(self, p, on):
        """The choice changed: kept. Turned off with changes waiting: they are never dropped; sent now, or left to wait."""
        wimp.set_option(KEEP_OPTION, keep_text(wimp.get_option(KEEP_OPTION), p, on))
        w = self.waiting(p) if not on else None
        if w and w[1]:
            box = wimp.create_box("Message from Configure", f"{len(w[2])} change(s) for {name_of(p)} are kept in this browser. They are not dropped: "
                                  "send them now, or let them wait in this browser until it takes them.", None, ("Send now", "Keep waiting"))
            self.boxes[box.id()] = lambda index: self.sync_now(p) if index == 0 else None

    def sync_now(self, p):
        try:
            self.synced[p] = self.cloud.sync_now(p) if self.cloud is not None else "Storage cannot be asked now."
        except Exception as e:
            self.synced[p] = f"Storage cannot be asked now: {e}"
        self.refresh()

    def discard_asked(self, p):
        """Discard waiting changes: asked first, naming how many and that they are lost."""
        w = self.waiting(p)
        if not w:
            return
        n = len(w[2])
        box = wimp.create_box("Message from Configure", f"Discard the {n} change{'s' if n != 1 else ''} waiting for {name_of(p)}? "
                              f"{'They are' if n != 1 else 'It is'} lost: never sent, and your files here go back to what {name_of(p)} has.",
                              None, ("Cancel", "Discard"))
        self.boxes[box.id()] = lambda index: self.discard(p) if index == 1 else None

    def discard(self, p):
        try:
            self.synced[p] = self.cloud.discard_waiting(p) if self.cloud is not None else "Storage cannot be asked now."
        except Exception as e:
            self.synced[p] = f"Storage cannot be asked now: {e}"
        self.refresh()

    def home_part(self, s):
        offers = self.offers()
        state = s["state"] if s else "starting"
        current = s["provider"] if s and s["provider"] and state in CONNECTED else "memory"
        if self.chosen not in offers:
            self.chosen = current if current in offers else "memory"
        connected = state in CONNECTED
        about = KINDS[self.chosen][1]
        if connected and self.chosen == current:
            about = about.split(" Connect opens")[0]
        out = [
            {"kind": "heading", "name": "home-heading", "label": "Home"},
            {"kind": "choice", "name": "provider", "label": "Keep Home in", "value": name_of(self.chosen), "options": [name_of(p) for p in offers]},
            {"kind": "label", "name": "about", "label": about},
        ]
        missing = [KINDS[p][2] for p in KINDS if p not in offers and KINDS[p][2]]
        if missing and state not in ("guest", "starting"):
            out.append({"kind": "label", "name": "missing", "label": "Not offered here: " + " ".join(missing)})
        left = self.unsaved(s)
        if left:
            many = "1 file" if left == 1 else f"{left} files" if left <= 999 else "Over 999 files"
            out += [{"kind": "label", "name": "unsaved", "label": f"{many} from before you connected: in memory only, in /home/.unsaved, and lost when the page is reloaded."},
                    {"kind": "button", "name": "copy", "label": "Save to " + ("the host folder" if current == "folder" else name_of(current)), "options": ["here"]}]
        # How it stands, and what may be done about it: the last line of the part.
        can_connect = self.chosen != "memory" and s is not None and not (self.chosen == current and connected)
        out.append({"kind": "label", "name": "now", "label": self.now(s)})
        out.append({"kind": "button", "name": "disconnect", "label": "Disconnect", "value": "" if connected else "disabled", "options": ["here"]})
        if state == "reconnect":
            out.append({"kind": "button", "name": "reconnect", "label": "Reconnect", "options": ["here"]})
        out.append({"kind": "button", "name": "connect", "label": "Connect", "value": "" if can_connect else "disabled", "options": ["here"]})
        out.append({"kind": "button", "name": "help", "label": "Help", "options": ["here"]})
        return out

    def folders_part(self):
        folders, states = self.folders(), self.states()
        out = [{"kind": "heading", "name": "folders-heading", "label": "Other folders"}]
        if not folders:
            out.append({"kind": "label", "name": "no-folders", "label": "None yet."})
        else:
            f = self.picked(folders, states)
            rows = {g["path"]: self.described(g, states.get(g["path"])) for g in folders}
            how, kind = states.get(f["path"], ("",))[0], f["kind"]
            lost = "What is in it is then lost." if kind == "memory" else "Its files stay where they are."
            out.append({"kind": "radio", "name": "folder", "label": "Choose one to change it", "value": rows[f["path"]], "options": list(rows.values())})
            out.append({"kind": "label", "name": "chosen-folder", "label": f"Chosen: {f['path']}. Disconnect keeps it in the list. Remove takes it out. {lost}"})
            # (Connect does whatever it waits for: to be mounted again, allowed again, or its provider connected.)
            out.append({"kind": "button", "name": "folder-disconnect", "label": "Disconnect", "value": "disabled" if f["off"] else "", "options": ["here"]})
            out.append({"kind": "button", "name": "folder-connect", "label": "Connect", "value": "" if f["off"] or how in ("allow", "connect", "reconnecting") else "disabled", "options": ["here"]})
            out.append({"kind": "button", "name": "remove", "label": "Remove", "options": ["here"]})
        out.append({"kind": "heading", "name": "add-heading", "label": "Add a folder"})
        out.append({"kind": "label", "name": "add-about", "label": "Another folder beside Home, at a path you choose: from a cloud provider, from this computer, or in memory."})
        out.append({"kind": "button", "name": "add", "label": "Add...", "options": ["here"]})
        out.append({"kind": "button", "name": "folders-help", "label": "Help", "options": ["here"]})
        return out

    def picked(self, folders, states):
        """The folder chosen in the list: the user's choice, else the first that waits for something, else the first."""
        waits = [f for f in folders if states.get(f["path"], ("",))[0] in ("allow", "connect", "reconnecting")]
        return next((f for f in folders if f["path"] == self.selected), (waits or folders)[0])

    def attach(self, pane):
        self.pane = pane

    def refresh(self):
        """Shows how things stand: the controls that changed alone, where the form is set out as it was."""
        if self.pane is None:
            return
        made = self.made()
        if [(c["kind"], c.get("name")) for c in made] == [(c["kind"], c.get("name")) for c in self.shown]:
            changed = [c for c, was in zip(made, self.shown) if c != was]
            if changed:
                self.pane.update_controls([wimp._control(c) for c in changed])
        else:
            wimp.set_controls(self.pane, made)
        self.shown = made

    # --- What it does ---------------------------------------------------------------------------------------

    def kinds_to_add(self):
        """What may be added here: memory and SSH folders always; host folders where the browser keeps them; a folder of each cloud provider this OSSys can connect."""
        offers, clouds = self.offers(), self.folder_offers()
        return [k for k in ADD_KINDS if k[1] in ("memory", "ssh") or (k[1] == "folder" and "folder" in offers) or k[1] in clouds]

    def added(self, folder):
        folders = [f for f in self.folders() if f["path"] != folder["path"]] + [folder]
        self.selected = folder["path"]
        wimp.set_option(FOLDERS, format_folders(folders))

    def open_adder(self, inside=""):
        if self.adder is not None:
            self.adder.close()
        self.adder = Adder(self.kinds_to_add(), {f["path"] for f in self.folders()}, self.added, inside)

    def asked(self, what):
        """Another program opened the section with more to say ("Storage#mount <directory>", the Filer's Mount...)."""
        verb, _, path = what.partition(" ")
        if verb == "mount":
            self.open_adder(path)

    def set_off(self, path, off):
        """Disconnects a folder of the list, or connects it again."""
        wimp.set_option(FOLDERS, format_folders([{**f, "off": off} if f["path"] == path else f for f in self.folders()]))

    def connect_folder(self, f, how):
        """Connect, for the folder chosen: what it waits for."""
        if f["off"]:
            # (Something made at its name meanwhile would be hidden by it.)
            if os.path.lexists(f["path"]):
                wimp.create_box("Message from Configure", f"{f['path']} is there already: rename or delete it, then connect the folder again.")
                return
            self.set_off(f["path"], False)
        if f["kind"] == "folder" and (f["off"] or how == "allow"):
            # The browser asks for each host folder it wants allowed again (/home's too) within this click.
            try:
                wimp._wimp().choose_from_host("allow-folders")
            except Exception:
                pass
        elif how in ("connect", "reconnecting") and f["kind"] == "ssh" and self.status() is not None:
            # (sshfs started again for it, at once: a password, if one is needed, is asked in a window.)
            self.cloud.connect_folders("ssh")
        elif how == "connect" and f["kind"] in KEYED and self.status() is not None:
            # (Its keys, in the bucket's window; then connected for the folders, /home staying as it is.)
            self.open_bucket("folders")
        elif how == "connect" and f["kind"] in CLOUDS and self.status() is not None:
            # (The provider's own page, within this click; /home stays as it is.)
            if not self.cloud.connect_folders(f["kind"]):
                wimp.create_box("Message from Configure", f"{name_of(f['kind'])} cannot be connected here.")

    def open_bucket(self, purpose):
        if self.bucket is not None:
            self.bucket.close()
        self.bucket = Bucket(self.cloud, purpose, lambda why: self.bucket_done(purpose, why))

    def bucket_done(self, purpose, why):
        """The bucket's keys work and the page has them: connected, as Home or for its folders."""
        if why or self.cloud is None:
            return
        if purpose == "folders":
            self.cloud.connect_folders("s3")
            return
        s = self.status()
        current = s["provider"] if s and s["state"] in CONNECTED else ""
        if current and current != "s3":
            self.cloud.disconnect()
        if not self.cloud.connect("s3", False):
            wimp.create_box("Message from Configure", f"{name_of('s3')} cannot be connected here.")

    def act(self, what):
        if what in ("help", "folders-help"):
            helppage.open_page(HELP_PAGES.get(self.chosen, "Storage.html") if what == "help" else "Storage.html")
            return
        if what.startswith("sync-"):
            self.synced[what[5:]] = "Syncing..."
            self.refresh()
            self.sync_now(what[5:])
            return
        if what.startswith("discard-"):
            self.discard_asked(what[8:])
            return
        if what == "add":
            self.open_adder()
            return
        if what in ("remove", "folder-disconnect", "folder-connect"):
            folders, states = self.folders(), self.states()
            if not folders:
                return
            f = self.picked(folders, states)
            self.selected = "" if what == "remove" else f["path"]
            if what == "remove":
                wimp.set_option(FOLDERS, format_folders([g for g in folders if g["path"] != f["path"]]))
            elif what == "folder-disconnect":
                self.set_off(f["path"], True)
            else:
                self.connect_folder(f, states.get(f["path"], ("",))[0])
            return
        s = self.status()
        if s is None or self.cloud is None:
            return
        current = s["provider"] if s["state"] in CONNECTED else ""
        if what == "disconnect" or (what == "connect" and self.chosen == "memory"):
            self.cloud.disconnect()
        elif what == "reconnect" and current in KEYED:
            self.open_bucket("home")
        elif what == "reconnect" and current:
            self.cloud.connect(current, False)
        elif what == "connect" and self.chosen in KEYED:
            self.open_bucket("home")
        elif what == "connect":
            # (Another provider is connected: Disconnect comes first.)
            if current and current != self.chosen:
                self.cloud.disconnect()
            if not self.cloud.connect(self.chosen, False):
                wimp.create_box("Message from Configure", f"{name_of(self.chosen)} cannot be connected here.")
        elif what == "copy":
            # (Never replacing what the storage already has.)
            subprocess.run(["/bin/cp", "-a", "-n", "/home/.unsaved/.", "/home/"], check=False)
            if self.unsaved(s, again=True):
                wimp.create_box("Message from Configure", "Some files could not be saved. They are still in /home/.unsaved.")

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        if self.bucket is not None:
            if kind == "window-closed" and target == self.bucket.id():
                self.bucket = None
                return True
            said = self.bucket.handle(event)
            if said == "closed":
                self.bucket.close()
                self.bucket = None
                self.refresh()
            if said:
                return True
        if self.adder is not None:
            if kind == "window-closed" and target == self.adder.id():
                self.adder = None
                return True
            said = self.adder.handle(event)
            if said == "closed":
                self.adder.close()
                self.adder = None
                self.refresh()
            if said:
                return True
        if kind == "box-choice" and target in self.boxes:
            done = self.boxes.pop(target)
            done(event.get("index", -1))
            return True
        if kind == "option-changed" and event["text"] in (HOME, OFFERS, FOLDERS, FOLDER_STATES, KEEP_OPTION):
            self.refresh()
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-changed" and event["text"] == "provider":
            shown = dict(self.pane.get_values()).get("provider", "")
            self.chosen = next((p for p in KINDS if name_of(p) == shown), self.chosen)
            self.refresh()
            return True
        if kind == "form-changed" and event["text"].startswith("keep-"):
            p = event["text"][5:]
            self.set_keep(p, dict(self.pane.get_values()).get(event["text"]) == "on")
            self.refresh()
            return True
        if kind == "form-changed" and event["text"] == "folder":
            row, states = dict(self.pane.get_values()).get("folder", ""), self.states()
            self.selected = next((f["path"] for f in self.folders() if self.described(f, states.get(f["path"])) == row), self.selected)
            self.refresh()
            return True
        if kind == "form-button":
            self.act(event["text"])
            self.refresh()
            return True
        return False

    def close(self):
        if self.bucket is not None:
            self.bucket.close()
            self.bucket = None
        if self.adder is not None:
            self.adder.close()
            self.adder = None
        try:
            self.watch.close()
        except Exception:
            pass
        self.pane = None
