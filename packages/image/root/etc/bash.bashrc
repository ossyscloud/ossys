# Read by every interactive bash (before ~/.bashrc).

# Applications are named !Name here, so "!" is not a history reference at the prompt: ./!Run can
# be typed as it is. History itself is untouched (the arrow keys, Ctrl-R, the history command,
# fc); only the !! and !word forms go. "set -H" brings them back for a session.
set +H

# In a Terminal window (OSSYS_TERMINAL, set by the Terminal for its shells), each prompt tells the terminal which directory the shell is in (OSC 7, a file: address), so that a suspended
# session's Terminal windows come back there. Nothing is shown; printf is bash's own, so no program runs.
__ossys_osc7() { local d=${PWD//%/%25}; d=${d//#/%23}; d=${d//\?/%3F}; printf '\e]7;file://ossys%s\a' "$d"; }
[ -n "$OSSYS_TERMINAL" ] && case "$PROMPT_COMMAND" in *__ossys_osc7*) ;; *) PROMPT_COMMAND="__ossys_osc7${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;; esac
