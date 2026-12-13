/* BBC BASIC V programs kept tokenised (RISC OS's file type &FFB): listed as BASIC's own LIST lists
   them (LISTO 0), and tokenised again as BASIC tokenises a line typed in. Nothing here knows of Edit's
   windows: text in and out is UTF-8, a program's bytes are RISC OS Latin-1.

   A program is lines, each 0D <number high> <number low> <length> <tokenised text>, the length counting
   those four bytes, and ends 0D FF. A line of the listing is its number in five columns and its text. */
#ifndef BASIC_H
#define BASIC_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* The highest line number, and the most a line's tokenised text may be (its length is a byte). */
#define BASIC_LAST_LINE 65279
#define BASIC_MOST_TEXT 251

/* What a program was when opened or last saved: each line's listing and its bytes, so that a line the user
   did not change is saved as it was. */
struct basic_program;

/* Whether `bytes` are a whole tokenised program: every line's start, number and length in order, ending
   0D FF at the very end. One look at the first byte settles it for anything else. */
bool basic_is_program(const uint8_t *bytes, size_t n);
/* The listing of a program (a line each, each ending \n), and what it was (into *kept): the caller's to
   free. NULL if the bytes are not a program. */
char *basic_open(const uint8_t *bytes, size_t n, struct basic_program **kept);
/* A program of no lines (a new file of the type). */
struct basic_program *basic_empty(void);
/* The program of a listing: its bytes (the caller's to free; their number in *n) and what they are (into
   *saved, for the next save once these are written), or NULL with *why saying which line cannot be saved
   and why (the caller's to free). Lines found unchanged in `kept` keep their bytes; others are tokenised.
   If no line has a number, lines are numbered from 10 in steps of 1, as TEXTLOAD numbers them. */
uint8_t *basic_save(const char *text, const struct basic_program *kept, size_t *n, struct basic_program **saved, char **why);
void basic_free(struct basic_program *p);

/* One line: its text (after the number) tokenised as BASIC tokenises a line typed in, from RISC OS
   Latin-1 bytes; into `out` (room for BASIC_MOST_TEXT + 1, the most written), its length returned (more
   than BASIC_MOST_TEXT: too long). */
size_t basic_tokenise(const uint8_t *text, size_t n, uint8_t *out);
/* One line's text (after the number) listed as LIST lists it, appended as UTF-8 to `out` (room for 10
   bytes a byte of `text`, and one for a closing zero); the length written returned. */
size_t basic_detokenise(const uint8_t *text, size_t n, char *out);

#endif
