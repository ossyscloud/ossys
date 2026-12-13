/**
 * Syntax colouring for text windows: a small tokenizer of our own, a line at a time.
 *
 * Each language is a set of states, each state a list of rules tried in order at the current place
 * (a pattern, the kind of text it is, and the state that follows). A state is carried from the end
 * of one line to the start of the next, which is all that block comments, long strings and the like
 * need; a line is coloured knowing only the state it starts in, so an edit recolours the lines it
 * touched and goes on only while the state at a line's end differs from what it was (textlayer.ts).
 *
 * The kinds are few, each a theme colour (`--syntax-<kind>`): keyword, type (types and built-ins),
 * string, number (numbers and constants), comment, meta (preprocessor lines, decorators, attributes,
 * variables in shells) and function (a name called or defined).
 *
 * Nothing here makes HTML: a line comes back as runs of [start, end, kind], and the page makes text
 * nodes of them.
 */

export type Kind = "" | "keyword" | "type" | "string" | "number" | "comment" | "meta" | "function";

/** The languages, by the name a program asks for, with the name a menu shows. */
export const LANGUAGES: Record<string, string> = {
  c: "C", cpp: "C++", python: "Python", javascript: "JavaScript", typescript: "TypeScript", shell: "Shell",
  html: "HTML", css: "CSS", json: "JSON", markdown: "Markdown", makefile: "Makefile", fortran: "Fortran",
  rust: "Rust", go: "Go", java: "Java", sql: "SQL", yaml: "YAML", toml: "TOML", ini: "INI", lua: "Lua",
  perl: "Perl", ruby: "Ruby", asm: "Assembly", bbcbasic: "BBC BASIC",
};

/** A rule: what it matches (no capturing groups), its kind ("word": a name, classified by the word lists), and the state after it. */
type Rule = [pattern: string, kind: Kind | "word", next?: string];
interface Spec {
  states: Record<string, Rule[]>;
  keywords?: string;
  types?: string;
  constants?: string;
  /** Names are matched without regard to case (SQL, Fortran). */
  ci?: boolean;
  /** A name with a capital and then a small letter is a type (Rust, Java, TypeScript). */
  capsTypes?: boolean;
}

interface Compiled { states: Map<string, { re: RegExp; rules: Rule[] }>; keywords: Set<string>; types: Set<string>; constants: Set<string>; ci: boolean; capsTypes: boolean }

// ---- Pieces many languages share ----

const DQ = String.raw`"(?:[^"\\]|\\.)*"?`;
const SQ = String.raw`'(?:[^'\\]|\\.)*'?`;
const NUM = String.raw`0[xX][\da-fA-F_']+[uUlLnN]*|0[bB][01_']+[uUlLnN]*|0[oO][0-7_]+|(?:\d[\d_']*(?:\.[\d_']*)?|\.\d[\d_']*)(?:[eEpP][+-]?\d+)?[a-zA-Z]*`;
const IDENT = String.raw`[A-Za-z_][\w]*`;
const SLASH_COMMENTS: Rule[] = [[String.raw`//.*`, "comment"], [String.raw`/\*.*?\*/`, "comment"], [String.raw`/\*.*`, "comment", "block"]];
const BLOCK: Rule[] = [[String.raw`.*?\*/`, "comment", "main"], [".+", "comment"]];
/** A string that may run on over lines: the whole of it on one line, or the start of it and a state that waits for its end. */
const long = (open: string, close: string, state: string, kind: Kind = "string"): Rule[] => [[`${open}(?:[^\\\\]|\\\\.)*?${close}`, kind], [`${open}.*`, kind, state]];
const longEnd = (close: string, kind: Kind = "string"): Rule[] => [[`(?:[^\\\\]|\\\\.)*?${close}`, kind, "main"], [".+", kind]];

const C_TYPES = "void char short int long float double signed unsigned bool _Bool size_t ssize_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t intptr_t uintptr_t ptrdiff_t off_t FILE va_list wchar_t char16_t char32_t";
const C_KEYWORDS = "auto break case const continue default do else enum extern for goto if inline register restrict return sizeof static struct switch typedef union volatile while _Alignas _Alignof _Atomic _Generic _Noreturn _Static_assert _Thread_local static_assert alignas alignof thread_local typeof";

function cLike(more: Rule[] = []): Record<string, Rule[]> {
  return {
    main: [
      [String.raw`(?<=^\s*#\s*include\s*)<[^>]*>`, "string"],
      [String.raw`^\s*#\s*\w+`, "meta"],
      ...SLASH_COMMENTS,
      ...more,
      [String.raw`(?:u8|[uUL])?${DQ}`, "string"],
      [String.raw`(?:u8|[uUL])?'(?:[^'\\]|\\.)*'`, "string"],
      [NUM, "number"],
      [IDENT, "word"],
    ],
    block: BLOCK,
  };
}

const JS_KEYWORDS = "async await break case catch class const continue debugger default delete do else export extends finally for from function get if import in instanceof let new of return set static super switch this throw try typeof var void while with yield as";
const JS_TYPES = "Array Boolean Date Error Function JSON Map Math Number Object Promise Proxy Reflect RegExp Set String Symbol WeakMap WeakSet BigInt console document window globalThis";
const TS_KEYWORDS = `${JS_KEYWORDS} abstract declare enum implements interface keyof namespace private protected public readonly type infer is satisfies override module asserts unique`;
const TS_TYPES = `${JS_TYPES} any boolean never number object string symbol unknown bigint void Record Partial Readonly Pick Omit`;

function jsLike(): Record<string, Rule[]> {
  return {
    main: [
      ...SLASH_COMMENTS,
      ["`(?:[^`\\\\]|\\\\.)*`", "string"],
      ["`.*", "string", "template"],
      [DQ, "string"],
      [SQ, "string"],
      [String.raw`@[\w.]+`, "meta"],
      [NUM, "number"],
      [String.raw`[A-Za-z_$][\w$]*`, "word"],
    ],
    block: BLOCK,
    template: longEnd("`"),
  };
}

const SPECS: Record<string, Spec> = {
  c: { states: cLike(), keywords: C_KEYWORDS, types: C_TYPES, constants: "NULL true false EOF stdin stdout stderr" },
  cpp: {
    states: cLike([[String.raw`R"\(.*?\)"`, "string"]]),
    keywords: `${C_KEYWORDS} alignas and and_eq asm bitand bitor catch class co_await co_return co_yield compl concept consteval constexpr constinit const_cast decltype delete dynamic_cast explicit export final friend mutable namespace new noexcept not not_eq operator or or_eq override private protected public reinterpret_cast requires static_cast template this throw try typeid typename using virtual xor xor_eq`,
    types: `${C_TYPES} std string vector map set unordered_map unordered_set unique_ptr shared_ptr optional variant array pair tuple string_view auto`,
    constants: "NULL nullptr true false",
  },
  python: {
    states: {
      main: [
        [String.raw`#.*`, "comment"],
        ...long(`(?:[rRbBuUfF]{1,2})?"""`, '"""', "tq2"),
        ...long(`(?:[rRbBuUfF]{1,2})?'''`, "'''", "tq1"),
        [String.raw`(?:[rRbBuUfF]{1,2})?${DQ}`, "string"],
        [String.raw`(?:[rRbBuUfF]{1,2})?${SQ}`, "string"],
        [String.raw`(?<=^\s*)@[\w.]+`, "meta"],
        [NUM, "number"],
        [IDENT, "word"],
      ],
      tq2: longEnd('"""'),
      tq1: longEnd("'''"),
    },
    keywords: "and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case type",
    types: "abs all any bin bool bytearray bytes callable chr classmethod compile complex delattr dict dir divmod enumerate eval exec filter float format frozenset getattr globals hasattr hash help hex id input int isinstance issubclass iter len list locals map max memoryview min next object oct open ord pow print property range repr reversed round set setattr slice sorted staticmethod str sum super tuple type vars zip self cls Exception ValueError TypeError KeyError IndexError OSError RuntimeError StopIteration",
    constants: "True False None NotImplemented Ellipsis __name__ __file__",
  },
  javascript: { states: jsLike(), keywords: JS_KEYWORDS, types: JS_TYPES, constants: "true false null undefined NaN Infinity" },
  typescript: { states: jsLike(), keywords: TS_KEYWORDS, types: TS_TYPES, constants: "true false null undefined NaN Infinity", capsTypes: true },
  shell: {
    states: {
      main: [
        [String.raw`(?<=^|[\s;|&(])#.*`, "comment"],
        [String.raw`\$\{[^}]*\}|\$\(\(|\$\w+|\$[@*#?$!-]`, "meta"],
        [String.raw`"(?:[^"\\]|\\.)*"`, "string"],
        [String.raw`".*`, "string", "dq"],
        [String.raw`'[^']*'`, "string"],
        [String.raw`'.*`, "string", "sq"],
        [String.raw`(?<![\w-])\d+(?![\w-])`, "number"],
        [String.raw`[A-Za-z_][\w-]*(?==)`, "type"],
        [String.raw`[A-Za-z_][\w.-]*`, "word"],
      ],
      dq: longEnd('"'),
      sq: [[".*?'", "string", "main"], [".+", "string"]],
    },
    keywords: "if then else elif fi for while until do done case esac in function select time return break continue local export readonly declare typeset unset shift exit",
    types: "echo printf cd read set eval exec source trap alias unalias test true false pwd let wait kill jobs fg bg umask getopts command builtin type hash ulimit",
  },
  html: {
    states: {
      main: [
        ["<!--.*?-->", "comment"],
        ["<!--.*", "comment", "comment"],
        [String.raw`<!\w[^>]*>`, "meta"],
        [String.raw`<script\b`, "keyword", "scripttag"],
        [String.raw`<style\b`, "keyword", "styletag"],
        [String.raw`</?[\w:-]+`, "keyword", "tag"],
        [String.raw`&[#\w]+;`, "number"],
      ],
      comment: [[".*?-->", "comment", "main"], [".+", "comment"]],
      tag: [[String.raw`/?>`, "keyword", "main"], [DQ, "string"], [SQ, "string"], [String.raw`[\w:.-]+`, "type"]],
      scripttag: [[">", "keyword", "js.main"], [DQ, "string"], [SQ, "string"], [String.raw`[\w:.-]+`, "type"]],
      styletag: [[">", "keyword", "css.main"], [DQ, "string"], [SQ, "string"], [String.raw`[\w:.-]+`, "type"]],
    },
    keywords: "", types: "",
  },
  css: {
    states: {
      main: [
        [String.raw`/\*.*?\*/`, "comment"],
        [String.raw`/\*.*`, "comment", "block"],
        [DQ, "string"],
        [SQ, "string"],
        [String.raw`@[\w-]+`, "keyword"],
        [String.raw`!important`, "keyword"],
        [String.raw`#[\da-fA-F]{3,8}(?![\w-])`, "number"],
        [String.raw`-?(?:\d+\.?\d*|\.\d+)(?:[a-zA-Z]+|%)?`, "number"],
        [String.raw`[\w-]+(?=\()`, "function"],
        [String.raw`--[\w-]+|[a-zA-Z-]+(?=\s*:(?!:)[^{]*(?:;|$))`, "type"],
        [String.raw`[.#][\w-]+|::?[\w-]+`, "meta"],
      ],
      block: BLOCK,
    },
  },
  json: {
    states: { main: [[String.raw`"(?:[^"\\]|\\.)*"(?=\s*:)`, "type"], [DQ, "string"], [String.raw`-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?`, "number"], [IDENT, "word"], ...SLASH_COMMENTS], block: BLOCK },
    constants: "true false null",
  },
  markdown: {
    states: {
      main: [
        [String.raw`^\s{0,3}(?:\x60{3,}|~{3,}).*`, "meta", "fence"],
        [String.raw`^\s{0,3}#{1,6}(?:\s.*|$)`, "keyword"],
        [String.raw`^\s{0,3}>.*`, "comment"],
        [String.raw`^\s*(?:[-*+]|\d+[.)])(?=\s)`, "meta"],
        [String.raw`^\s{0,3}(?:[-*_]\s*){3,}$`, "meta"],
        ["<!--.*?-->", "comment"],
        [String.raw`\x60[^\x60]*\x60`, "string"],
        [String.raw`!?\[[^\]]*\]\([^)]*\)`, "function"],
        [String.raw`\*\*[^*]+\*\*|__[^_]+__`, "type"],
        [String.raw`(?<![\w*])\*[^*\s][^*]*\*|(?<!\w)_[^_\s][^_]*_(?!\w)`, "type"],
        [String.raw`[\w]+`, ""],
      ],
      fence: [[String.raw`^\s{0,3}(?:\x60{3,}|~{3,})\s*$`, "meta", "main"], [".+", "string"]],
    },
  },
  makefile: {
    states: {
      main: [
        [String.raw`#.*`, "comment"],
        [String.raw`\$[({][^)}]*[)}]|\$[@<^?*%+|$]`, "meta"],
        [String.raw`^-?(?:ifeq|ifneq|ifdef|ifndef|else|endif|include|define|endef|export|unexport|override|vpath|sinclude)\b`, "keyword"],
        [String.raw`^[\w.\-/$()]+(?=\s*(?:[:+?!]?=))`, "type"],
        [String.raw`^[^\s:=#][^:=#]*(?=::?(?!=))`, "function"],
        [DQ, "string"],
        [SQ, "string"],
        [String.raw`[\w.-]+`, ""],
      ],
    },
  },
  fortran: {
    states: {
      main: [
        [String.raw`!.*`, "comment"],
        [String.raw`^#\s*\w+.*`, "meta"],
        [String.raw`"(?:[^"]|"")*"?`, "string"],
        [String.raw`'(?:[^']|'')*'?`, "string"],
        [String.raw`\.(?:true|false)\.(?:_\w+)?`, "number"],
        [String.raw`\.(?:and|or|not|eqv|neqv|eq|ne|lt|le|gt|ge)\.`, "keyword"],
        [String.raw`(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?(?:_\w+)?`, "number"],
        [IDENT, "word"],
      ],
    },
    ci: true,
    keywords: "program end module submodule contains use only implicit none subroutine function result recursive pure elemental call return if then else elseif endif do enddo while select case default where elsewhere forall stop continue exit cycle go to goto allocate deallocate nullify intent in out inout optional parameter save public private interface procedure abstract extends allocatable pointer target dimension common data equivalence external intrinsic print write read open close inquire format block associate import bind value volatile sequence enum enumerator include",
    types: "integer real double precision complex character logical type class kind len size shape sum product maxval minval abs sqrt exp log sin cos tan mod present allocated associated trim adjustl len_trim huge tiny epsilon",
  },
  rust: {
    states: {
      main: [
        ...SLASH_COMMENTS,
        [String.raw`#!?\[[^\]]*\]`, "meta"],
        [String.raw`b?r#*"[^"]*"#*`, "string"],
        [String.raw`b?"(?:[^"\\]|\\.)*"`, "string"],
        [String.raw`b?".*`, "string", "dq"],
        [String.raw`b?'(?:[^'\\]|\\.[^']*)'`, "string"],
        [String.raw`'[A-Za-z_]\w*`, "meta"],
        [String.raw`${IDENT}!`, "function"],
        [NUM, "number"],
        [IDENT, "word"],
      ],
      block: BLOCK,
      dq: longEnd('"'),
    },
    keywords: "as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type unsafe use where while yield",
    types: "bool char str u8 u16 u32 u64 u128 usize i8 i16 i32 i64 i128 isize f32 f64",
    constants: "true false None Some Ok Err",
    capsTypes: true,
  },
  go: {
    states: {
      main: [...SLASH_COMMENTS, ["`[^`]*`", "string"], ["`.*", "string", "raw"], [DQ, "string"], [String.raw`'(?:[^'\\]|\\.)*'`, "string"], [NUM, "number"], [IDENT, "word"]],
      block: BLOCK,
      raw: [[".*?`", "string", "main"], [".+", "string"]],
    },
    keywords: "break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var",
    types: "bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable append cap close copy delete len make new panic print println recover",
    constants: "true false nil iota",
  },
  java: {
    states: {
      main: [...SLASH_COMMENTS, ...long('"""', '"""', "text"), [DQ, "string"], [String.raw`'(?:[^'\\]|\\.)*'`, "string"], [String.raw`@\w+`, "meta"], [NUM, "number"], [IDENT, "word"]],
      block: BLOCK,
      text: longEnd('"""'),
    },
    keywords: "abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public return static strictfp super switch synchronized this throw throws transient try volatile while var record sealed permits yield",
    types: "boolean byte char double float int long short void",
    constants: "true false null",
    capsTypes: true,
  },
  sql: {
    states: {
      main: [[String.raw`--.*`, "comment"], [String.raw`/\*.*?\*/`, "comment"], [String.raw`/\*.*`, "comment", "block"], [String.raw`'(?:[^']|'')*'?`, "string"], [String.raw`"[^"]*"?|\x60[^\x60]*\x60?`, "type"], [NUM, "number"], [IDENT, "word"]],
      block: BLOCK,
    },
    ci: true,
    keywords: "select from where and or not insert into values update set delete create table drop alter add column index view primary key foreign references join inner left right outer full cross on as group by order having limit offset union all distinct case when then else end is in between like exists begin commit rollback transaction default unique check constraint with returning if replace trigger database schema grant revoke asc desc",
    types: "int integer smallint bigint real float double decimal numeric char varchar text blob date time timestamp boolean serial count sum avg min max coalesce",
    constants: "null true false",
  },
  yaml: {
    states: {
      main: [
        [String.raw`(?<=^|\s)#.*`, "comment"],
        [String.raw`^(?:---|\.\.\.)(?=\s|$)`, "meta"],
        [String.raw`(?<=^\s*(?:-\s+)*)[^\s#'"{}\[\],:&*!|>-][^#:]*?(?=:(?:\s|$))`, "type"],
        [String.raw`(?<=^\s*(?:-\s+)*)(?:"(?:[^"\\]|\\.)*"|'[^']*')(?=\s*:(?:\s|$))`, "type"],
        [DQ, "string"],
        [String.raw`'(?:[^']|'')*'?`, "string"],
        [String.raw`[&*][\w-]+|!!?[\w-]*`, "meta"],
        [String.raw`(?<![\w.-])-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?![\w.-])`, "number"],
        [String.raw`(?<![\w-])(?:true|false|null|yes|no|on|off|~)(?![\w-])`, "number"],
        [String.raw`[\w-]+`, ""],
      ],
    },
  },
  toml: {
    states: {
      main: [
        [String.raw`#.*`, "comment"],
        [String.raw`^\s*\[\[?[^\]]*\]\]?`, "keyword"],
        [String.raw`(?<=^\s*)[\w."'-]+(?=\s*=)`, "type"],
        ...long('"""', '"""', "tq2"),
        [`'''.*?'''`, "string"],
        [`'''.*`, "string", "tq1"],
        [DQ, "string"],
        [String.raw`'[^']*'?`, "string"],
        [String.raw`\d{4}-\d\d-\d\d(?:[T ]\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)?)?`, "number"],
        [NUM, "number"],
        [String.raw`(?<![\w-])(?:true|false|inf|nan)(?![\w-])`, "number"],
      ],
      tq2: longEnd('"""'),
      tq1: [[".*?'''", "string", "main"], [".+", "string"]],
    },
  },
  ini: {
    states: {
      main: [
        [String.raw`^\s*[;#].*`, "comment"],
        [String.raw`^\s*\[[^\]]*\]`, "keyword"],
        [String.raw`(?<=^\s*)[^=:\s][^=:]*?(?=\s*[=:])`, "type"],
        [DQ, "string"],
        [String.raw`(?<![\w.])-?\d+(?:\.\d+)?(?![\w.])`, "number"],
        [String.raw`(?<![\w-])(?:true|false|yes|no|on|off)(?![\w-])`, "number"],
        [String.raw`[\w-]+`, ""],
      ],
    },
  },
  lua: {
    states: {
      main: [
        [String.raw`--\[\[.*?\]\]`, "comment"],
        [String.raw`--\[\[.*`, "comment", "block"],
        [String.raw`--.*`, "comment"],
        [String.raw`\[\[.*?\]\]`, "string"],
        [String.raw`\[\[.*`, "string", "long"],
        [DQ, "string"],
        [SQ, "string"],
        [NUM, "number"],
        [IDENT, "word"],
      ],
      block: [[String.raw`.*?\]\]`, "comment", "main"], [".+", "comment"]],
      long: [[String.raw`.*?\]\]`, "string", "main"], [".+", "string"]],
    },
    keywords: "and break do else elseif end for function goto if in local not or repeat return then until while",
    types: "print pairs ipairs type tostring tonumber require error assert pcall xpcall select next rawget rawset setmetatable getmetatable string table math io os coroutine utf8",
    constants: "true false nil",
  },
  perl: {
    states: {
      main: [
        [String.raw`^=\w+.*`, "comment", "pod"],
        [String.raw`(?<=^|[\s;{(])#.*`, "comment"],
        [String.raw`[$@%&][\w:]+|\$[^\w\s]`, "meta"],
        [DQ, "string"],
        [SQ, "string"],
        [NUM, "number"],
        [IDENT, "word"],
      ],
      pod: [[String.raw`^=cut\b.*`, "comment", "main"], [".+", "comment"]],
    },
    keywords: "my our local sub if elsif else unless while until for foreach do last next redo return use no require package BEGIN END and or not eq ne lt gt le ge cmp qw q qq",
    types: "print printf say open close die warn push pop shift unshift split join map grep sort keys values exists delete defined scalar length substr chomp chop lc uc sprintf ref bless",
    constants: "undef __FILE__ __LINE__ STDIN STDOUT STDERR",
  },
  ruby: {
    states: {
      main: [
        [String.raw`^=begin\b.*`, "comment", "doc"],
        [String.raw`#.*`, "comment"],
        [DQ, "string"],
        [SQ, "string"],
        [String.raw`(?<!:):[A-Za-z_]\w*[?!]?`, "number"],
        [String.raw`@@?\w+|\$\w+`, "meta"],
        [NUM, "number"],
        [String.raw`[A-Za-z_]\w*[?!]?`, "word"],
      ],
      doc: [[String.raw`^=end\b.*`, "comment", "main"], [".+", "comment"]],
    },
    keywords: "alias and begin break case class def defined? do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield require require_relative include extend attr_accessor attr_reader attr_writer private protected public lambda proc",
    types: "puts print p raise loop Integer Float String Array Hash Symbol Proc Kernel Object Comparable Enumerable",
    constants: "true false nil __FILE__ __LINE__",
    capsTypes: true,
  },
  asm: {
    states: {
      main: [
        [String.raw`[;#].*|//.*`, "comment"],
        [String.raw`/\*.*?\*/`, "comment"],
        [String.raw`/\*.*`, "comment", "block"],
        [String.raw`(?<=^\s*)[\w.$]+:`, "function"],
        [String.raw`\.[A-Za-z_]\w*`, "meta"],
        [DQ, "string"],
        [String.raw`'(?:[^'\\]|\\.)*'`, "string"],
        [String.raw`%[A-Za-z]\w*`, "type"],
        [String.raw`[#$]?(?:0[xX][\da-fA-F]+|\d+)\b`, "number"],
        [String.raw`[A-Za-z_][\w.]*`, ""],
      ],
      block: BLOCK,
    },
  },
};

// ---- BBC BASIC V ----

/**
 * Its keywords in the order BASIC tries them (the first that matches is the one), "!" marking those that are
 * no keyword before a letter, digit, _ or ` ("TIMER" is a name, "TOTAL" is TO and TAL). As Edit's basic.c tokenises.
 */
const BASIC_KEYWORDS = "AND ABS ACS ADVAL ASC ASN ATN AUTO APPEND BGET! BPUT! BEATS BEAT COLOUR CALL CASE CHAIN CHR$ CLEAR! CLOSE! CLG! CLS! COS COUNT! CIRCLE CRUNCH COLOR DATA DEG DEF DELETE DIV DIM DRAW ENDPROC! EDIT ENDWHILE! ENDCASE! ENDIF! END! ENVELOPE ELSE EVAL ERL! ERROR EOF! EOR ERR! EXP EXT! ELLIPSE FOR FALSE! FILL FN GOTO GET$ GET GOSUB GCOL HIMEM! HELP! INPUT IF INKEY$ INKEY INT INSTR( INSTALL LIST LINE LOAD LOMEM! LOCAL LEFT$( LEN LET LOG LN LIBRARY LVAR! MID$( MODE MOD MOVE MOUSE NEXT NEW! NOT OLD! ON OFF OF ORIGIN OR OPENIN OPENOUT OPENUP OSCLI OTHERWISE OVERLAY PRINT PAGE! PTR! PI! PLOT POINT( POINT PROC POS! QUIT RETURN! REPEAT REPORT! READ REM RUN! RAD RESTORE RIGHT$( RND! RECTANGLE RENUMBER STEP SAVE SGN SIN SQR SOUND SPC STR$ STRING$( STOP! STEREO SUM SWAP SYS TAN TAB( TEMPO TEXTLOAD TEXTSAVE THEN TIME! TINT TO TRACE TRUE! TWINO TWIN! UNTIL USR VDU VAL VPOS! VOICES VOICE WHILE WHEN WAIT! WIDTH"
  .split(" ").map((w) => w.replace("!", "").replace(/[$(]/g, (c) => `\\${c}`) + (w.endsWith("!") ? "(?![A-Za-z0-9_`])" : "")).join("|");
const BASIC_NAME = "[A-Za-z0-9_`]";

SPECS.bbcbasic = {
  states: {
    main: [
      // A line's number; a command for the operating system, from * at the start of a statement to the line's end.
      [String.raw`(?<=^\s*)\d+`, "meta"],
      [String.raw`(?<=(?:^\s*\d*|:|THEN|ELSE) *)\*.*`, "type"],
      [String.raw`REM.*`, "comment"],
      // DATA's items are kept as they are written.
      [String.raw`(?<=(?<!${BASIC_NAME})DATA).+`, "string"],
      [String.raw`"(?:[^"]|"")*"?`, "string"],
      [String.raw`(?:PROC|FN)${BASIC_NAME}*`, "function"],
      [String.raw`&[\dA-Fa-f]+|%[01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:E[-+]?\d+)?`, "number"],
      // Keywords are found where a name starts, and a name that begins with one is that keyword and the rest, as BASIC has it.
      [`(?:${BASIC_KEYWORDS})`, "keyword"],
      [`${BASIC_NAME}+[%$]?`, ""],
    ],
  },
};

// Sticky regexps match from the current place only; every state ends with rules that take plain text a run at a time.
const PLAIN: Rule[] = [[String.raw`\s+`, ""], [String.raw`\w+`, ""], [String.raw`[^\w\s]`, ""]];
const compiled = new Map<string, Compiled | null>();

function words(list = "", ci = false): Set<string> { return new Set(list.split(/\s+/).filter(Boolean).map((w) => (ci ? w.toLowerCase() : w))); }

function compile(name: string): Compiled | null {
  if (compiled.has(name)) return compiled.get(name)!;
  const spec = SPECS[name];
  if (!spec) { compiled.set(name, null); return null; }
  const states = new Map<string, { re: RegExp; rules: Rule[] }>();
  const add = (prefix: string, from: Spec) => {
    for (const [state, rules] of Object.entries(from.states)) {
      // An embedded language's states are its own (js.main, css.block, ...); its rules lead to its own states, and the HTML end tag leads back.
      const own: Rule[] = rules.map(([p, k, next]) => [p, k, next && prefix && !next.includes(".") ? prefix + next : next]);
      if (prefix && state === "main") own.unshift([prefix === "js." ? String.raw`</script\b[^>]*>` : String.raw`</style\b[^>]*>`, "keyword", "main"]);
      const all = [...own, ...PLAIN];
      states.set(prefix + state, { re: new RegExp(all.map(([p]) => `(${p})`).join("|"), from.ci ? "iy" : "y"), rules: all });
    }
  };
  add("", spec);
  if (name === "html") { add("js.", SPECS.javascript!); add("css.", SPECS.css!); }
  const result: Compiled = {
    states, keywords: words(spec.keywords, spec.ci), types: words(spec.types, spec.ci), constants: words(spec.constants, spec.ci),
    ci: spec.ci === true, capsTypes: spec.capsTypes === true,
  };
  // Embedded script and style take JavaScript's names.
  if (name === "html") { result.keywords = words(JS_KEYWORDS); result.types = words(JS_TYPES); result.constants = words("true false null undefined"); }
  compiled.set(name, result);
  return result;
}

/** Whether there is such a language. */
export function known(language: string): boolean { return language in SPECS; }

/** The state a text starts in. */
export const START = "main";

/**
 * Colours one line, starting in `state`. Returns the runs (start, end, kind; plain text left out)
 * and the state at its end.
 */
export function colourLine(language: string, line: string, state: string): { runs: Array<[number, number, Kind]>; end: string } {
  const lang = compile(language);
  const runs: Array<[number, number, Kind]> = [];
  if (!lang) return { runs, end: state };
  let at = 0;
  while (at < line.length) {
    const here = lang.states.get(state) ?? lang.states.get(START)!;
    here.re.lastIndex = at;
    const m = here.re.exec(line);
    if (!m || m[0].length === 0) { at++; continue; }
    let group = 1;
    while (m[group] === undefined) group++;
    const [, ruleKind, next] = here.rules[group - 1]!;
    const end = at + m[0].length;
    const kind: Kind = ruleKind === "word" ? classify(lang, m[0], line, end) : ruleKind;
    if (kind) {
      const last = runs[runs.length - 1];
      if (last && last[1] === at && last[2] === kind) last[1] = end;
      else runs.push([at, end, kind]);
    }
    at = end;
    if (next) state = next;
  }
  return { runs, end: state };
}

const CALL = /\s*\(/y;
function classify(lang: Compiled, word: string, line: string, end: number): Kind {
  const w = lang.ci ? word.toLowerCase() : word;
  if (lang.keywords.has(w)) return "keyword";
  if (lang.constants.has(w)) return "number";
  if (lang.types.has(w)) return "type";
  CALL.lastIndex = end;
  if (CALL.test(line)) return "function";
  if (lang.capsTypes && /^[A-Z]\w*[a-z]/.test(word)) return "type";
  return "";
}
