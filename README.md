# adc-002 Chunk Protocol Workbench

Local run

```bash
npm ci
npm run dev
```

Container run

```bash
docker compose up --build
```

The workbench parses UTF-8 byte streams with deterministic chunk boundaries and
supports two framing modes, switched from the segmented control above the editor:

- **JSON Lines** — one UTF-8 JSON value per line, terminated by a raw LF (`0x0A`).
- **Length-prefixed frames (`LP4BE`)** — a fixed **4-byte unsigned big-endian**
  length prefix followed by exactly that many **UTF-8 bytes** of frame body.
  The prefix is **not** counted in the length, and the body must be exactly one
  JSON value (trailing data is rejected).

Length is byte based, so a Chinese character (3 UTF-8 bytes) or emoji split
across chunk boundaries is reassembled before decoding and can never end a
frame early. Switching modes keeps each mode's own editor text and every parse
builds a fresh assembler/carry buffer — the old mode's buffer is never shared.

## Trace and verification

The state-machine trace retains, for every chunk:

- the **source bytes** of the chunk as spaced hex (`SRC BYTES`);
- the **current frame range** — prefix `[start, start+4)` and declared body
  `[bodyStart, bodyStart + length)` with received/declared counts;
- the **frame state before and after** each chunk crossing
  (`块前 → 块后`: `IDLE / PREFIX k/4 / BODY received/declared / ERROR`);
- a completed-frame range table with absolute offsets and JSON previews.

The 样例核对 panel runs the acceptance matrix live. The same checks are
available on the command line:

```bash
npm run verify
```

(uses Node's TypeScript stripping; Node 22+)

Canonical fixtures and their asserted numbers:

| Fixture | Chunk | Result |
| --- | --- | --- |
| `lp-cross-split` — two frames incl. `跨块 UTF-8 🌡️`; the character `块` (`E5 9D 97`) is split as `E5` \| `9D 97` across the `[24,32)` / `[32,40)` boundary | 8 B | **2 records**, no error; frame ranges `#0 body [4,50) 46B`, `#1 prefix @50 body [54,84) 30B` |
| `lp-cross-align` — `{"ok":true}`: 11 B body + 4 B prefix = 15 B = 3×5, body ends exactly on a chunk boundary at offset 15 | 5 B | **1 record**, no error |
| `lp-over-declared` — valid frame `{"type":"ok"}` then a frame whose prefix declares 15 B while its body `{"type":"bad"}` is 14 B | 1…16 B sweep | **1 record** (first frame delivered); error offset **36** = declared frame end `17 + 4 + 15`, EOF **35**, missing **1 B**, invariant across chunk sizes |
| `jsonl-lp-parity` — the same 3 logical records encoded as JSONL and LP4BE | 1…13 B | identical record sequences, 3 records each |

Error-offset convention: for a short prefix/body the offset is the **expected
end of the incomplete unit** (e.g. 36 for the +1-byte fixture); for bad JSON /
bad UTF-8 / a JSONL line it is the start offset of the offending unit; for malformed
hex input it is the character index in the cleaned hex text.

## Scripts

- `npm run dev` — Vite dev server
- `npm run typecheck` — `tsc --noEmit`
- `npm run build` — production build to `dist/`
- `npm run verify` / `npm test` — framed-fixture assertions (`scripts/verify-framing.ts`)
