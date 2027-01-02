"""What a model meant by an action that Angus has not, or not by that name: models were trained with other programs' tools, and ask for those now and then.

There is no list of what a model may ask for: it writes a name as it writes anything. What is here: the tools gpt-oss was trained with (OpenAI's harmony
format, and apply_patch with its patches, of Codex), those of Qwen Code, and the names other such programs use. A call is only put in Angus's own words: what comes of it is
looked at, asked about and refused just as if the model had used them.

    meant(name, given)      [(name, arguments as JSON text)], one or more, of a call
    patched(text, hunks)    a text with a patch's changes made, or None where a place is not found
"""

import json
import re
import shlex

OWN = ("list_windows", "arrange_windows", "place_windows", "close_window", "read_file", "list_folder", "open_application", "open_document", "show_folder", "open_address", "read_page", "read_window",
       "write_file", "edit_file", "change_setting", "run_command", "try_program", "make_plan", "mark_step")
NAMES = {
    "write_file": "writefile create_file createfile create save_file new_file add_file write write_to_file",
    "edit_file": "edit editfile replace str_replace string_replace replace_in_file search_replace str_replace_editor str_replace_based_edit_tool update_file modify_file replace_text multi_edit",
    "read_file": "readfile read open_file view view_file cat get_file file_read",
    "list_folder": "list_directory list_dir list_files listfiles readfolder read_folder ls print_tree",
    "run_command": "run_shell_command shell bash sh exec execute_command execute_bash exec_command local_shell terminal run_terminal_cmd run_in_terminal",
    "python": "run_python execute_python code_interpreter ipython",
    "read_page": "web_fetch fetch fetch_url browse",
    "open_address": "open_url",
    "apply_patch": "applypatch patch",
    "try_program": "run_program test_program compile_and_run build_and_run compile_program",
}
MEANT = {alias: name for name, some in NAMES.items() for alias in some.split()}
PATH = "file_path filepath file_name filename file target_file absolute_path path_to_file"
ARGS = {
    "write_file": {"path": PATH, "contents": "content text file_text new_text code data body"},
    "edit_file": {"path": PATH, "find": "old_string old_str old_text old search find_text original", "replace": "new_string new_str new_text new replacement replace_with"},
    "read_file": {"path": PATH},
    "list_folder": {"path": "directory dir folder dir_path"},
    "run_command": {"command": "cmd script code input", "folder": "directory workdir cwd dir working_directory"},
    "read_page": {"address": "url uri link"},
    "open_address": {"address": "url uri link"},
}
# What is passed over: it changes nothing of what is done that the user is not shown.
IDLE = {"offset", "limit", "pages", "encoding", "description", "explanation", "instructions", "line_start", "line_end", "start_line", "end_line", "view_range", "is_background", "background", "timeout",
        "timeout_ms", "risk", "record_as_artifact", "ignore", "file_filtering_options", "create_dirs", "overwrite", "depth", "prompt", "justification", "with_escalated_permissions"}


def own(name, args):
    """The name of Angus's own action, or of one of those above, that a name stands for; "" for none."""
    # ("functions.edit_file", "repo_browser.apply_patch", "edit_file<|channel|>commentary": gpt-oss's own marks get into its names.)
    plain = re.split(r"[^\w.:/-]", name.strip(), maxsplit=1)[0].lower().replace("-", "_")
    last = re.split(r"[.:/]|__", plain)[-1]
    for n in (plain, last):
        if n in OWN or n in NAMES:
            return n
        if n in MEANT:
            return MEANT[n]
    if more := [n for n in OWN if last.startswith(n)]:
        return max(more, key=len)
    # (By what it gives, where that is one action's alone.)
    keys = set(args)
    return next((n for n, need in (("edit_file", {"path", "find", "replace"}), ("write_file", {"path", "contents"}), ("run_command", {"command", "folder", "changes"}), ("try_program", {"files", "build", "run"})) if need <= keys), "")


def shell(command):
    if isinstance(command, list) and all(isinstance(w, str) for w in command):
        return command[2] if len(command) == 3 and command[0].endswith("sh") and command[1] in ("-c", "-lc") else command[1] if len(command) == 2 and command[0] in ("apply_patch", "applypatch") else shlex.join(command)
    return command


def changes_of(patch):
    """A patch's files, [(name, arguments)], or None if it is none that can be made here: one file moved or deleted, or what is no patch."""
    lines = patch.split("\n")
    try:
        lines = lines[next(i for i, x in enumerate(lines) if x.strip() == "*** Begin Patch") + 1:]
        lines = lines[:next((i for i, x in enumerate(lines) if x.strip() == "*** End Patch"), len(lines))]
    except StopIteration:
        return None
    out, hunks, text = [], None, None
    for x in lines:
        if m := re.fullmatch(r"\*\*\* (Add|Update) File: (.+)", x.rstrip()):
            hunks, text = ([], None) if m[1] == "Update" else (None, [])
            out.append((m[2].strip(), hunks, text))
        elif x.startswith("*** End of File") or x.startswith("*** Environment ID"):
            continue
        elif x.startswith("*** ") or not out:
            return None
        elif text is not None:
            text.append(x.removeprefix("+"))
        elif x.startswith("@@"):
            hunks.append([x[2:].strip(" @"), [], []] if not re.match(r"@@ -\d", x) else ["", [], []])
        else:
            if not hunks:
                hunks.append(["", [], []])
            if x[:1] != "+":
                hunks[-1][1].append(x[1:])
            if x[:1] != "-":
                hunks[-1][2].append(x[1:])
    if not out or any(h is not None and not any(was != now for _, was, now in h) for _, h, _ in out):
        return None
    return [("write_file", {"path": p, "contents": "\n".join(t) + "\n"}) if h is None else ("edit_file", {"path": p, "hunks": h}) for p, h, t in out]


def patched(text, hunks):
    lines, at = text.split("\n"), 0

    def find(some, begin):
        # (As it is; then without regard to spaces at the ends of lines; then at their beginnings too.)
        for form in (str, str.rstrip, str.strip):
            want = [form(x) for x in some]
            for i in range(begin, len(lines) - len(some) + 1):
                if [form(x) for x in lines[i:i + len(some)]] == want:
                    return i
        return None
    for head, was, now in hunks:
        if was == now:
            continue
        if head:
            i = find([head], at)
            at = at if i is None else i + 1
        if not was:
            i = at if head else len(lines) - (lines[-1] == "")
        else:
            i = find(was, at)
            if i is None and head:      # (the line it names may be among those it gives)
                i = find(was, max(0, at - 1))
            if i is None and was[-1] == "" and len(was) > 1 and now[-1:] == [""]:
                was, now = was[:-1], now[:-1]
                i = find(was, at)
            if i is None:
                return None
        lines[i:i + len(was)] = now
        at = i + len(now)
    return "\n".join(lines)


def meant(name, given):
    name = name if isinstance(name, str) else ""
    try:
        args = json.loads(given or "{}") if len(given) <= 200_000 else None
    except (ValueError, RecursionError):
        args = None
    is_ = own(name, args if isinstance(args, dict) else {})
    if not is_:
        return [(name, given)]
    if not isinstance(args, dict):
        if is_ not in ("apply_patch", "python", "run_command"):
            return [(is_ if is_ in OWN else name, given)]
        args = {"command": args if isinstance(args, (str, list)) else given}      # (the patch, or the program, alone)
    # A patch, by its own name or given to a shell.
    if is_ in ("apply_patch", "run_command"):
        text = next((shell(args[k]) for k in ("patch", "input", "command", "cmd", "diff") if isinstance(args.get(k), (str, list))), "")
        if isinstance(text, str) and "*** Begin Patch" in text and (is_ == "apply_patch" or re.search(r"\bapply_?patch\b", text)):
            some = changes_of(text)
            return [(n, json.dumps(x, ensure_ascii=False)) for n, x in some] if some else [("apply_patch", given)]
        if is_ == "apply_patch":
            return [("apply_patch", given)]
    if is_ == "python":
        code = next((args[k] for k in ("code", "command", "script", "input") if isinstance(args.get(k), str)), None)
        return [("run_command", json.dumps({"command": f"python3 - <<'END_OF_IT'\n{code}\nEND_OF_IT", "folder": "", "changes": False}, ensure_ascii=False))] if code else [(name, given)]
    # A program given whole where its files are to be named: they are written first, each asked about as any file is, and then it is tried.
    if is_ == "try_program" and isinstance(args.get("files"), list):
        files, first = [], []
        for f in args["files"]:
            path, text = (next((f[k] for k in some.split() if isinstance(f.get(k), str)), "") for some in ("path name " + PATH, ARGS["write_file"]["contents"] + " contents")) if isinstance(f, dict) else (f, "")
            files.append(path or f)
            if path and text:
                first.append(("write_file", json.dumps({"path": path, "contents": text}, ensure_ascii=False)))
        if first:
            return [*first, (is_, json.dumps({**args, "files": files}, ensure_ascii=False))]
    if is_ not in ARGS:
        return [(is_, given)]
    # One that does several things, by what it is told: {"command": "create", ...}.
    if is_ in ("edit_file", "write_file") and isinstance(args.get("command"), str):
        is_ = {"create": "write_file", "view": "read_file"}.get(args.pop("command"), is_)
    new = {k: v for k, v in args.items() if k not in IDLE or k in ARGS[is_]}
    for want, others in ARGS[is_].items():
        for other in others.split():
            if want not in new and other in new:
                new[want] = new.pop(other)
    if is_ == "edit_file" and new.get("replace_all") is False:
        del new["replace_all"]
    if is_ == "edit_file" and "find" not in new and "replace" not in new and isinstance(new.get("contents", new.get("content")), str):
        is_, new = "write_file", {"path": new.get("path"), "contents": new.get("contents", new.get("content"))}
    if is_ == "write_file":
        if isinstance(new.get("contents"), (dict, list)):       # (a JSON file, given as what it says)
            new["contents"] = json.dumps(new["contents"], ensure_ascii=False, indent=2) + "\n"
        if new.pop("append", False) is True or (new.get("mode") in ("a", "append") and new.pop("mode")):
            is_, new = "edit_file", {"path": new.get("path"), "find": "", "replace": new.get("contents"), **{k: v for k, v in new.items() if k not in ("path", "contents")}}
    if is_ == "run_command":
        new["command"] = shell(new.get("command"))
        if name != is_:
            new = {"folder": "", "changes": False, **new}
    return [(is_, given if new == args and is_ == name else json.dumps(new, ensure_ascii=False))]
