# The job Models: its protocol, version 1

What OSSys and OSSys Helper say to each other about language models (ADR 0201). It is the app's own, and small: which models are here, which is
loaded, and questions with their answers. There is no word in it for fetching, deleting, making or copying a model, nor for anything else Ollama can do.

The connection is a WebSocket to `ws://127.0.0.1:7678/ossys-models/1`, begun as every job's is (`../ossys-netd/PROTOCOL.md`, "Proof: OSSys Helper"): CHALLENGE,
PROOF, HELLO with the token of a pairing that has a yes for `models`, then WELCOME. Frames are the relay's: an operation (1 byte), a number the page chooses for each
question (4 bytes, little-endian), a payload of at most 65,536 bytes. Where a payload is words, they are JSON.

| From the page | | From the app | |
| --- | --- | --- | --- |
| `0x10` MODELS | what is here | `0x81` WELCOME | `{"version":1,"name":"OSSys Helper 0.2.3"}`, number 0 |
| `0x11` ASK | a piece of a question: a byte (bit 0: more follow), then the piece | `0x90` LISTED | the answer to MODELS |
| `0x12` STOP | that question is not wanted any more | `0x91` PIECE | a piece of an answer |
| | | `0x92` DONE | its end |
| | | `0x93` FAILED | in place of an answer, or in the middle of one: a code (2 bytes, little-endian), then why, in words |
| | | `0x8f` ERROR | the connection is over: a code, then why |

- **LISTED**: `{"ollama":true,"models":[{"name","title","maker","size","context","tools","pictures","thinks"}],"loaded":null or {"name","size","card","until"}}`. Only models that are here whole. `thinks` (since 0.2.3): it can think before it answers, if the question asks for that.
- `context` is the tokens the model is loaded to hold: since 0.2.4 the user may choose it in the app, so it can differ from one LISTED to the next. The page cannot set it.
- **ASK**: `{"model","most","messages","tools","think"}`. `think` (since 0.2.3, and only for a model whose `thinks` is true): it is to think first. A message: `{"role","text","thought","pictures","calls","call","tool"}`; `role` is `system`, `user`, `assistant` or `tool`;
  `pictures` are JPEGs or PNGs in base64; `calls` are what the assistant asked for, `{"id","name","arguments"}`; `call` and `tool` say which of them a `tool` message
  answers; `thought` is what an assistant message came with, sent back only if the app gave it. A tool: `{"name","description","parameters"}`. `most`: tokens of the answer. A word that is not among these is refused.
- **PIECE**: `{"text"}` or `{"calls"}`; since 0.2.1 also `{"thought"}`, what the model thinks before it answers, never part of the answer, and `{"doing"}`, what is
  done meanwhile: `waiting` (for another question), `starting` (Ollama), `loading` (the model), `reading` (the question). A page passes over a word it does not know. **DONE**: `{"end","read","wrote"}`; `end` is `stop`, `length`, `calls` or `stopped`; the others are tokens.
  Since 0.2.9 also `kept`, how many of those read were still there from the question before, and `read_ms` and `wrote_ms`, how long reading the rest and writing took.
- **FAILED**'s codes: 1 the model (or Ollama) is not here, 2 too many questions at once, 3 too long for the model, 4 not a question, 5 it failed.

Limits: a question of 8 MB, 2,000 messages, 100 tools and 20 pictures; four questions at once from a connection and six from all, answered one at a time in the order they come to it.
What is too long for the model is refused, never cut without a word. When the connection closes, its answers stop.
