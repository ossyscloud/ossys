"""Mattermost for Chat: its REST API (version 4) and its WebSocket's events, in the terms of chatlib's
model. Written from Mattermost's published API documentation.

Signing in: a personal access token (which an administrator lets a user make, in Profile > Security),
or a user name or email address with a password (and the code of an authenticator app where the
account has multi-factor authentication). Either way the token is kept in this object's memory only,
sent only to the server it came from, as `Authorization: Bearer`, and as the WebSocket's challenge
(a browser cannot put a header on a WebSocket). It is never written down or put in a message.
"""

import json
import re
import secrets
import urllib.parse

import chatlib as c

NAME = "Mattermost"
API = "/api/v4"
# Mattermost's ids: 26 letters and digits.
ID = re.compile(r"^[a-z0-9]{26}$")
KINDS = {"O": "public", "P": "private", "D": "direct", "G": "group"}
# (Error ids that mean the account needs its authenticator app's code.)
MFA_ERRORS = ("mfa.validate_token.authenticate.app_error", "api.user.check_user_mfa.bad_code.app_error",
              "ent.mfa.validate_token.authenticate.app_error", "mfa.mfa_disabled.app_error")


def good_id(value):
    return isinstance(value, str) and bool(ID.match(value))


def q(part):
    return urllib.parse.quote(str(part), safe="")


class Mattermost:
    """One signed-in account on one Mattermost server."""

    name = NAME

    def __init__(self, base, route):
        self.base, self.route = base, route
        self.http = route.http
        self._token = ""
        self.session = False      # (a password sign-in's session, which Sign out ends on the server)
        self.me = None            # chatlib.User
        self.version = ""
        self.users = {}           # id -> chatlib.User
        self._seq = 0

    # -- Requests --

    def call(self, method, path, body=None, raw=False, most=None, headers=None):
        """A request with the token; the answer's JSON (or bytes, `raw`). SignedOut on 401; ChatError otherwise."""
        hs = {"Accept": "application/json", "X-Requested-With": "XMLHttpRequest", **(headers or {})}
        if self._token:
            hs["Authorization"] = f"Bearer {self._token}"
        data = b""
        if body is not None and not isinstance(body, (bytes, bytearray)):
            data = json.dumps(body).encode()
            hs["Content-Type"] = "application/json"
        elif body is not None:
            data = bytes(body)
        try:
            status, got_headers, content = self.http.request(method, API + path, hs, data, most=most)
        except c.Unreachable as e:
            raise c.Unreachable(f"Could not reach the server: {e}") from None
        if status == 401:
            raise c.SignedOut(self.said(content) or "The server no longer takes this sign-in: sign in again.")
        if status >= 400:
            raise c.ChatError(f"The server said {status}: {self.said(content) or 'no reason given'}")
        if raw:
            return content, got_headers
        return c.decode_json(content) if content.strip() else {}

    @staticmethod
    def said(content):
        """The message a Mattermost error carries, as text (escaped where it is shown)."""
        try:
            return c.one_line(json.loads(content).get("message", ""), 300)
        except (ValueError, AttributeError, TypeError, UnicodeDecodeError):
            return ""

    @staticmethod
    def error_id(content):
        try:
            return str(json.loads(content).get("id", ""))
        except (ValueError, AttributeError, TypeError, UnicodeDecodeError):
            return ""

    # -- Finding the server --

    @staticmethod
    def probe(http_):
        """Asks the server something any Mattermost answers without a sign-in (for chatlib.choose_route)."""
        status, _, content = http_.request("GET", API + "/system/ping", {"Accept": "application/json"}, b"", timeout=20)
        try:
            ok = status == 200 and str(json.loads(content).get("status", "")).upper() == "OK"
        except (ValueError, AttributeError, UnicodeDecodeError):
            ok = False
        if not ok:
            raise c.ChatError(f"The server at that address answered, but not as Mattermost does ({status}).")

    # -- Signing in and out --

    def sign_in_token(self, token):
        token = (token or "").strip()
        if not re.fullmatch(r"[A-Za-z0-9_.-]{16,200}", token):
            raise c.ChatError("That is not a personal access token (it is a long run of letters and digits, made in "
                              "Profile > Security > Personal Access Tokens).")
        self._token, self.session = token, False
        try:
            self.load_me()
        except c.SignedOut:
            self._token = ""
            raise c.ChatError("The server did not take that token: it may have been revoked, or personal access tokens "
                              "may be turned off on this server (its administrator turns them on).") from None
        except c.ChatError:
            self._token = ""
            raise

    def sign_in_password(self, login, password, code=""):
        """Signs in with a user name (or email address) and password, and the authenticator's code if the
        account has one. ChatError with `mfa` True when the code is what is missing or wrong."""
        body = {"login_id": (login or "").strip(), "password": password or ""}
        if code:
            body["token"] = code.strip()
        try:
            status, headers, content = self.http.request("POST", API + "/users/login",
                                                          {"Content-Type": "application/json", "Accept": "application/json",
                                                           "X-Requested-With": "XMLHttpRequest"}, json.dumps(body).encode())
        except c.Unreachable as e:
            raise c.Unreachable(f"Could not reach the server: {e}") from None
        if status != 200:
            err = c.ChatError(f"The server refused: {self.said(content) or status}")
            err.mfa = self.error_id(content) in MFA_ERRORS
            if err.mfa:
                err.args = ("This account needs the code from its authenticator app: type it in MFA code." if not code
                            else "The server did not take that MFA code: type the one your authenticator app shows now.",)
            raise err
        token = headers.get("token", "")
        if not token:
            raise c.ChatError("The server took the password, but its answer did not let OSSys see the session (the Token "
                              "header). Its administrator must add Token to CorsExposedHeaders; or sign in with a personal "
                              "access token, or through the network helper.")
        self._token, self.session = token, True
        self.load_me(c.decode_json(content))

    def sign_out(self):
        """Ends a password sign-in's session on the server (a personal access token stays as it is), and forgets the token."""
        try:
            if self.session and self._token:
                self.call("POST", "/users/logout", {})
        except c.ChatError:
            pass
        finally:
            self._token, self.session = "", False

    def load_me(self, me=None):
        me = me or self.call("GET", "/users/me")
        if not good_id(me.get("id")):
            raise c.ChatError("The server's answer about this account was not what Chat expected.")
        self.me = self.user_of(me)

    def user_of(self, u):
        full = " ".join(x for x in (u.get("first_name", ""), u.get("last_name", "")) if x)
        user = c.User(u.get("id", ""), u.get("username", ""), full)
        if good_id(user.id):
            self.users[user.id] = user
        return user

    # -- What the account sees --

    def teams(self):
        return [{"id": t["id"], "name": c.show(t.get("display_name") or t.get("name") or "Team")}
                for t in self.call("GET", "/users/me/teams") if good_id(t.get("id"))]

    def channels(self, team):
        """The team's channels the account is in (public, private, direct and group), with unread counts."""
        if not good_id(team):
            raise c.ChatError("That is not a team of this server.")
        listed = self.call("GET", f"/users/me/teams/{q(team)}/channels")
        members = {m.get("channel_id"): m for m in self.call("GET", f"/users/me/teams/{q(team)}/channels/members")}
        out, wanted = [], set()
        for ch in listed:
            if not good_id(ch.get("id")) or ch.get("delete_at"):
                continue
            kind = KINDS.get(ch.get("type"), "public")
            other = ""
            if kind == "direct":
                ids = [x for x in str(ch.get("name", "")).split("__") if good_id(x)]
                other = next((x for x in ids if x != self.me.id), self.me.id if ids else "")
                if other:
                    wanted.add(other)
            channel = c.Channel(ch["id"], team, kind, ch.get("display_name") or ch.get("name") or "", ch.get("name", ""), other)
            m = members.get(ch["id"]) or {}
            channel.unread = max(0, int(ch.get("total_msg_count") or 0) - int(m.get("msg_count") or 0))
            channel.mentions = int(m.get("mention_count") or 0)
            channel.viewed = int(m.get("last_viewed_at") or 0)
            channel.last_at = int(ch.get("last_post_at") or 0)
            out.append(channel)
        self.need_users(wanted)
        for ch in out:
            if ch.kind == "direct":
                ch.name = self.users[ch.other].shown() if ch.other in self.users else ch.name
        return out

    def need_users(self, ids):
        """Fetches the people not yet known among `ids`."""
        missing = sorted(x for x in set(ids) if good_id(x) and x not in self.users)
        for at in range(0, len(missing), 100):
            for u in self.call("POST", "/users/ids", missing[at:at + 100]):
                self.user_of(u)

    def user(self, uid):
        return self.users.get(uid) or c.User(uid, "someone")

    def post_of(self, p):
        if not good_id(p.get("id")):
            return None
        meta = p.get("metadata") or {}
        files = [c.File(f["id"], f.get("name", "file"), f.get("size", 0), f.get("mime_type", ""),
                        bool(f.get("has_preview_image")) or str(f.get("mime_type", "")).lower() in ("image/png", "image/jpeg", "image/gif", "image/webp"))
                 for f in meta.get("files") or [] if good_id(f.get("id"))]
        reactions = {}
        for r in meta.get("reactions") or []:
            name = str(r.get("emoji_name", ""))
            if c.EMOJI_NAME.fullmatch(name) and good_id(r.get("user_id")):
                reactions.setdefault(name, []).append(r["user_id"])
        return c.Post(p["id"], p.get("channel_id", ""), p.get("user_id", ""), p.get("message", ""), p.get("create_at", 0),
                      p.get("edit_at", 0), p.get("root_id", "") if good_id(p.get("root_id", "")) else "", p.get("reply_count", 0),
                      files, reactions, str(p.get("type", ""))[:40], bool(p.get("delete_at")))

    def posts_of(self, got):
        """A posts list's answer ({"order", "posts"}) as posts, oldest first, with their people fetched."""
        table = got.get("posts") or {}
        posts = [self.post_of(table[pid]) for pid in got.get("order") or [] if isinstance(table.get(pid), dict)]
        posts = [p for p in posts if p]
        self.need_users(p.user for p in posts)
        return sorted(posts, key=lambda p: p.at)

    def posts(self, channel, before=""):
        """A page of a channel's posts, oldest first; those before the post `before` if given."""
        if not good_id(channel) or (before and not good_id(before)):
            raise c.ChatError("That is not a channel of this server.")
        query = {"per_page": str(c.PAGE), "page": "0"}
        if before:
            query["before"] = before
        return self.posts_of(self.call("GET", f"/channels/{q(channel)}/posts?" + urllib.parse.urlencode(query)))

    def thread(self, root):
        if not good_id(root):
            raise c.ChatError("That is not a post of this server.")
        return self.posts_of(self.call("GET", f"/posts/{q(root)}/thread"))

    def mark_read(self, channel):
        if good_id(channel):
            self.call("POST", "/channels/members/me/view", {"channel_id": channel})

    # -- Changing things --

    def send(self, channel, text, root="", file_ids=()):
        if not good_id(channel) or (root and not good_id(root)):
            raise c.ChatError("That is not a channel of this server.")
        body = {"channel_id": channel, "message": text}
        if root:
            body["root_id"] = root
        if file_ids:
            body["file_ids"] = [f for f in file_ids if good_id(f)]
        p = self.post_of(self.call("POST", "/posts", body))
        if p is None:
            raise c.ChatError("The server's answer to the post was not what Chat expected.")
        return p

    def edit(self, pid, text):
        if not good_id(pid):
            raise c.ChatError("That is not a post of this server.")
        return self.post_of(self.call("PUT", f"/posts/{q(pid)}/patch", {"message": text}))

    def delete(self, pid):
        if good_id(pid):
            self.call("DELETE", f"/posts/{q(pid)}")

    def react(self, pid, name):
        if good_id(pid) and c.EMOJI_NAME.fullmatch(name or ""):
            self.call("POST", "/reactions", {"user_id": self.me.id, "post_id": pid, "emoji_name": name})

    def unreact(self, pid, name):
        if good_id(pid) and c.EMOJI_NAME.fullmatch(name or ""):
            self.call("DELETE", f"/users/{q(self.me.id)}/posts/{q(pid)}/reactions/{q(name)}")

    def find_people(self, words, team=""):
        body = {"term": (words or "").strip()[:64]}
        if good_id(team):
            body["team_id"] = team
        return [self.user_of(u) for u in self.call("POST", "/users/search", body) if good_id(u.get("id"))]

    def direct(self, uid):
        """The direct conversation with one person (made if there is none yet): a chatlib.Channel."""
        if not good_id(uid):
            raise c.ChatError("That is not a person on this server.")
        ch = self.call("POST", "/channels/direct", [self.me.id, uid])
        if not good_id(ch.get("id")):
            raise c.ChatError("The server's answer was not what Chat expected.")
        self.need_users([uid])
        return c.Channel(ch["id"], "", "direct", self.user(uid).shown(), ch.get("name", ""), uid)

    def file_limit(self):
        """The largest file the server takes, in bytes (its MaxFileSize; 50 MB if it does not say)."""
        try:
            got = self.call("GET", "/config/client?format=old")
            return max(1, int(got.get("MaxFileSize") or 52428800))
        except (c.ChatError, ValueError, TypeError):
            return 52428800

    def upload(self, channel, name, data):
        """Puts a file on the server for a post in `channel`: its id (for send's file_ids)."""
        if not good_id(channel):
            raise c.ChatError("That is not a channel of this server.")
        boundary = "ossys" + secrets.token_hex(12)
        safe = c.safe_name(name).replace('"', "_")
        body = (f'--{boundary}\r\nContent-Disposition: form-data; name="channel_id"\r\n\r\n{channel}\r\n'
                f'--{boundary}\r\nContent-Disposition: form-data; name="files"; filename="{safe}"\r\n'
                f"Content-Type: application/octet-stream\r\n\r\n").encode() + bytes(data) + f"\r\n--{boundary}--\r\n".encode()
        got = self.call("POST", f"/files?channel_id={q(channel)}", body, headers={"Content-Type": f"multipart/form-data; boundary={boundary}"})
        infos = got.get("file_infos") or []
        if not infos or not good_id(infos[0].get("id")):
            raise c.ChatError(f"The server did not take {safe}.")
        return infos[0]["id"]

    def thumbnail(self, fid, most=c.PICTURE_MOST):
        """A picture file's thumbnail (made by the server, a JPEG) as bytes, or None if it is too large."""
        if not good_id(fid):
            return None
        data, _ = self.call("GET", f"/files/{q(fid)}/thumbnail", raw=True, most=most)
        return data if len(data) <= most else None

    def file_bytes(self, fid):
        if not good_id(fid):
            raise c.ChatError("That is not a file of this server.")
        return self.call("GET", f"/files/{q(fid)}", raw=True)[0]

    # -- Events --

    def events_url(self):
        parts = urllib.parse.urlsplit(self.base)
        return urllib.parse.urlunsplit(("wss" if parts.scheme == "https" else "ws", parts.netloc, parts.path + API + "/websocket", "", ""))

    def open_events(self, websocket):
        """Opens the event stream with `websocket(url, headers)` (the Net module's, by the route chosen) and
        authenticates it by the challenge message, which works the same through the browser and the relay."""
        ws = websocket(self.events_url())
        self._seq += 1
        ws.send(json.dumps({"seq": self._seq, "action": "authentication_challenge", "data": {"token": self._token}}))
        return ws

    def typing_message(self, channel, root=""):
        if not good_id(channel):
            return None
        self._seq += 1
        return json.dumps({"seq": self._seq, "action": "user_typing", "data": {"channel_id": channel, "parent_id": root if good_id(root) else ""}})

    def event(self, text):
        """One message of the event stream as a chatlib.Event (kind "other" for what Chat does not use)."""
        try:
            m = json.loads(text)
        except (ValueError, TypeError):
            return c.Event("other")
        if not isinstance(m, dict):
            return c.Event("other")
        if "seq_reply" in m:
            ok = m.get("status") == "OK"
            return c.Event("reply", ok=ok, text="" if ok else c.one_line((m.get("error") or {}).get("message", "") or "refused", 200),
                           seq=m.get("seq_reply") or 0)
        kind = m.get("event")
        data = m.get("data") if isinstance(m.get("data"), dict) else {}
        where = m.get("broadcast") if isinstance(m.get("broadcast"), dict) else {}
        channel = where.get("channel_id") or data.get("channel_id") or ""
        channel = channel if good_id(channel) else ""
        if kind == "hello":
            self.version = c.one_line(data.get("server_version", ""), 60)
            return c.Event("hello")
        if kind in ("posted", "post_edited", "post_deleted"):
            try:
                post = self.post_of(json.loads(data.get("post") or "{}"))
            except (ValueError, TypeError, AttributeError):
                post = None
            if post is None:
                return c.Event("other")
            try:
                mentions = [x for x in json.loads(data.get("mentions") or "[]") if good_id(x)]
            except (ValueError, TypeError):
                mentions = []
            return c.Event({"posted": "post", "post_edited": "edited", "post_deleted": "deleted"}[kind], post.channel, post,
                           post.user, mentions=mentions)
        if kind in ("reaction_added", "reaction_removed"):
            try:
                r = json.loads(data.get("reaction") or "{}")
            except (ValueError, TypeError):
                return c.Event("other")
            name, pid, uid = str(r.get("emoji_name", "")), r.get("post_id"), r.get("user_id")
            if not (c.EMOJI_NAME.fullmatch(name) and good_id(pid) and good_id(uid)):
                return c.Event("other")
            ev = c.Event("reaction" if kind == "reaction_added" else "unreaction", channel, None, uid, name)
            ev.post_id = pid
            return ev
        if kind == "typing":
            uid = data.get("user_id")
            ev = c.Event("typing", channel, None, uid if good_id(uid) else "")
            ev.root = data.get("parent_id") if good_id(data.get("parent_id", "")) else ""
            return ev
        if kind == "channel_viewed":
            return c.Event("viewed", data.get("channel_id") if good_id(data.get("channel_id", "")) else "")
        if kind == "multiple_channels_viewed":
            ev = c.Event("viewed")
            ev.channels = [x for x in (data.get("channel_times") or {}) if good_id(x)]
            return ev
        if kind in ("channel_created", "channel_updated", "channel_deleted", "direct_added", "group_added", "user_added",
                    "user_removed", "added_to_team", "leave_team"):
            return c.Event("channel", channel)
        return c.Event("other")
