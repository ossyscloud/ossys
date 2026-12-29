# Read by every interactive bash (before ~/.bashrc).

# Applications are named !Name here, so "!" is not a history reference at the prompt: ./!Run can
# be typed as it is. History itself is untouched (the arrow keys, Ctrl-R, the history command,
# fc); only the !! and !word forms go. "set -H" brings them back for a session.
set +H

# In a Terminal window (OSSYS_TERMINAL, set by the Terminal for its shells), each prompt tells the terminal which directory the shell is in (OSC 7, a file: address), so that a suspended
# session's Terminal windows come back there. Nothing is shown; printf is bash's own, so no program runs.
__ossys_osc7() { local d=${PWD//%/%25}; d=${d//#/%23}; d=${d//\?/%3F}; printf '\e]7;file://ossys%s\a' "$d"; }
[ -n "$OSSYS_TERMINAL" ] && case "$PROMPT_COMMAND" in *__ossys_osc7*) ;; *) PROMPT_COMMAND="__ossys_osc7${PROMPT_COMMAND:+; $PROMPT_COMMAND}" ;; esac

# Where the user confines Linux programs (Configure > System), a name found nowhere on PATH that apt installed in ~/linux
# runs through Blink, a script too, and so confined. (That directory is not for PATH then: a script found there by name
# would run under OSSys's own sh, not confined.) Everywhere else, and for any other name, bash's own words.
command_not_found_handle() {
  local d
  case $1 in */*) ;; *)
    for d in usr/bin usr/games usr/sbin; do
      d=${HOME%/linux/home}/linux/$d/$1
      [ -f "$d" ] && [ -x "$d" ] && /usr/bin/blink -c 2>/dev/null && { shift; exec /usr/bin/blink "$d" "$@"; }
    done ;;
  esac
  printf '%s: %s: command not found\n' "$0" "$1" >&2
  return 127
}
