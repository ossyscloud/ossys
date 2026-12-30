"""A long label wraps (a form's "wrap" option: one width, words onto the next line). Without it a label is one line up
to the page's own limit, and its pane is as wide as the longest. A short label stays as it is: "wrap" keeps room for
two lines."""

LONG = 75  # characters: about what one line of that width holds


def wrapped(controls):
    for c in controls:
        if c["kind"] == "label" and len(c["label"]) > LONG and not c.get("options"):
            c["options"] = ["wrap"]
    return controls
