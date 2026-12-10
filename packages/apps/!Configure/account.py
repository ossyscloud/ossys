"""The Account section's pane: the account OSSys is used with, behind the sign-in gate.

What it shows is the read-only option system.account, which the page sets from the gate's summary
(GET /gate/api/account, asked beside the start): the login name, the email address, whether the account may use the
site's relay, and the address of the gate's own account page. The section is listed only while that option reads
something (its "needs"), so not without a gate. Nothing about the account is changed here: passkeys, the address and
signing out everywhere are on the account page, outside OSSys, which "Manage account..." opens in a new tab of the
browser. No program inside OSSys can reach those (its requests carry no cookie of the gate's).
"""

import json
import time

from ossys import wimp

ACCOUNT = "system.account"


def summary():
    """The account as the page was told it, or None."""
    try:
        said = json.loads(wimp.get_option(ACCOUNT) or "null")
    except ValueError:
        return None
    return said if isinstance(said, dict) and isinstance(said.get("login"), str) else None


class Form:
    """The pane: `controls()` gives what it shows, `attach(pane)` and `refresh()` as Configure's other forms,
    `handle(event)` takes what is for it (True if it did), `close()` when it goes."""

    def __init__(self):
        self.pane = None
        self.watch = wimp.watch_options([ACCOUNT])

    def controls(self):
        a = summary()
        if a is None:
            return [{"kind": "label", "name": "none", "label": "This OSSys is not behind a sign-in gate: there is no account."}]
        expires = a.get("expires")
        until = f" It works until {time.strftime('%Y-%m-%d', time.gmtime(expires / 1000 - 86400))}." if isinstance(expires, (int, float)) else ""
        net = ("This account may use the site's relay for networking." if a.get("networking")
               else "This account does not use the site's relay: OSSys reaches sites that allow it from the browser, or a relay of your own (Network).")
        return [
            {"kind": "heading", "name": "heading", "label": "Your account"},
            {"kind": "display", "name": "login", "label": "Login name", "value": a["login"]},
            {"kind": "display", "name": "name", "label": "Name", "value": str(a.get("name", ""))},
            {"kind": "display", "name": "email", "label": "Email address", "value": str(a.get("email", ""))},
            {"kind": "label", "name": "role", "label": ("An admin of this OSSys." if a.get("role") == "admin" else "") + until},
            {"kind": "label", "name": "networking", "label": net},
            {"kind": "label", "name": "about", "label": "Passkeys, the email address and signing out everywhere are on your account page, which opens in a new tab."},
            {"kind": "button", "name": "manage", "label": "Manage account..."},
        ]

    def attach(self, pane):
        self.pane = pane

    def refresh(self):
        if self.pane is not None:
            wimp.set_controls(self.pane, self.controls())

    def handle(self, event):
        kind, target = event["kind"], event["target"]
        if kind == "option-changed" and event["text"] == ACCOUNT:
            self.refresh()
            return True
        if self.pane is None or target != self.pane.id():
            return False
        if kind == "form-button" and event["text"] == "manage":
            a = summary()
            url = a.get("url") if a else None
            if isinstance(url, str) and url.startswith(("https://", "http://")):
                try:
                    wimp.open_url(url)
                except Exception as e:
                    wimp.create_box("Message from Configure", f"The account page cannot be opened: {e}")
            return True
        return False

    def close(self):
        try:
            self.watch.close()
        except Exception:
            pass
        self.pane = None
