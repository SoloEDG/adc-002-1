/**
 * Protocol parsing core for the Chunk Protocol Workbench.
 *
 * Two wire modes share the same chunk-feeding / trace model:
 *
 *  - `jsonl`: UTF-8 JSON values separated by a raw LF (0x0A) byte.
 *  - `lp4be`: fixed 4-byte unsigned big-endian length prefix, then exactly
 *    that many UTF-8 bytes of frame body. The prefix is NOT part of the body
 *    length. The body must be exactly one JSON value.
 *
 * Every framing decision is made on raw bytes, so a UTF-8 multi-byte
 * character split across chunk boundaries can never terminate a frame early:
 * length accounting is byte based and a body is decoded only once its full
 * declared byte range has arrived.
 */

export type FrameMode = 'jsonl' | 'lp4be'

export type ParsedRecord = { type?: string; [key: string]: unknown }

export type TraceEvent = 'chunk' | 'flush' | 'hex-error'

/** Assembler phase for a length-prefixed frame. */
export type LPPhase = 'IDLE' | 'PREFIX' | 'BODY' | 'ERROR'

/**
 * Immutable-ish snapshot of the LP assembler at a chunk boundary.
 * `lpBefore` / `lpAfter` on every trace row preserve the frame state on both
 * sides of each chunk crossing.
 */
export type LPFrameSnapshot = {
  phase: LPPhase
  /** Frame currently being assembled (0-based; increments after completion). */
  frameIndex: number
  /** Prefix bytes collected so far (0..4). */
  prefixHave: number
  /** Absolute byte offset of the current/next 4-byte prefix start. */
  prefixStart: number
  /** Declared body length from the prefix (null until the 4 prefix bytes arrive). */
  declaredLength: number | null
  /** Absolute offset of the body start (= prefixStart + 4). */
  bodyStart: number | null
  /** Body bytes assembled so far. */
  bodyReceived: number
  /** Absolute exclusive end of the declared body (= bodyStart + declared). */
  bodyEnd: number | null
  /** Bytes still missing to reach the declared length. */
  missing: number | null
}

/** Current frame range rendered in the trace. Offsets are absolute, end-exclusive. */
export type LPFrameView = {
  index: number
  prefixStart: number
  prefixEnd: number
  bodyStart: number
  bodyEnd: number | null
  declaredLength: number | null
  received: number
  complete: boolean
}

/** JSONL line range rendered in the trace. */
export type JsonlLineView = {
  index: number
  lineStart: number
  lineEnd: number
  byteLength: number
  complete: boolean
}

export type TraceRow = {
  index: number
  event: TraceEvent
  /** Absolute offset of this chunk's first source byte (flush rows use EOF). */
  offset: number
  /** Absolute offset one past this chunk's last source byte. */
  chunkEnd: number
  /** Number of source bytes in this chunk (0 for flush/hex-error rows). */
  bytes: number
  /** Retained source bytes of the chunk as spaced hex. */
  hex: string
  state: string
  output: string
  /** True when a frame/line was already incomplete at this chunk's start. */
  crossChunk: boolean
  spanLabel?: string
  lpFrame?: LPFrameView | null
  lpBefore?: LPFrameSnapshot | null
  lpAfter?: LPFrameSnapshot | null
  jsonlLine?: JsonlLineView | null
}

export type CompletedLPFrame = {
  index: number
  prefixStart: number
  prefixEnd: number
  bodyStart: number
  bodyEnd: number
  declaredLength: number
  record: ParsedRecord
}

export type ErrorKind = 'hex' | 'short-prefix' | 'short-body' | 'bad-utf8' | 'bad-json' | 'jsonl'

export type ParseErrorDetail = {
  kind: ErrorKind
  /**
   * Primary error offset, always an absolute source-stream offset:
   *  - short prefix/body: the expected end of the incomplete unit
   *    (prefixStart + 4 / bodyStart + declaredLength);
   *  - bad JSON / bad UTF-8 / JSONL line: the start offset of the offending unit;
   *  - hex: character index in the cleaned hex text.
   */
  offset: number
  /** Actual end of the source stream when a truncation was detected. */
  eofOffset?: number
  /** Number of bytes missing for a short unit. */
  missing?: number
  frameIndex?: number
  message: string
}

export type ParseResult = {
  mode: FrameMode
  byteLength: number
  records: ParsedRecord[]
  trace: TraceRow[]
  frames: CompletedLPFrame[]
  error: string | null
  errorOffset: number | null
  errorDetail: ParseErrorDetail | null
  decoded: string
  chunkCount: number
}

/* ------------------------------------------------------------------ */
/* Byte / hex helpers                                                  */
/* ------------------------------------------------------------------ */

const textEncoder = new TextEncoder()
const fatalUtf8Decoder = new TextDecoder('utf-8', { fatal: true })
const lenientUtf8Decoder = new TextDecoder('utf-8')

export function concatBytes(...parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.length, 0)
  const out = new Uint8Array(total)
  let cursor = 0
  for (const part of parts) {
    out.set(part, cursor)
    cursor += part.length
  }
  return out
}

/** Spaced lowercase hex, e.g. `00 00 00 2e`. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (let i = 0; i < bytes.length; i += 1) {
    if (i) out += ' '
    out += bytes[i]!.toString(16).padStart(2, '0')
  }
  return out
}

/** Pretty hex editor content: 16 bytes per line. */
export function prettyHex(bytes: Uint8Array, perLine = 16): string {
  const lines: string[] = []
  for (let i = 0; i < bytes.length; i += perLine) {
    lines.push(bytesToHex(bytes.subarray(i, Math.min(bytes.length, i + perLine))))
  }
  return lines.join('\n')
}

export class HexDecodeError extends Error {
  /** Character index in the whitespace-stripped hex text. */
  readonly offset: number
  constructor(message: string, offset: number) {
    super(message)
    this.name = 'HexDecodeError'
    this.offset = offset
  }
}

/**
 * Decode a hex stream. Tolerates whitespace, commas, semicolons, dashes,
 * `0x` prefixes and line breaks. Throws {@link HexDecodeError} with a
 * character offset for malformed input.
 */
export function hexToBytes(text: string): Uint8Array {
  const cleaned = text.replace(/0x/gi, '').replace(/[\s,;:|_-]/g, '')
  if (cleaned.length % 2 !== 0) {
    throw new HexDecodeError(`十六进制字符数为奇数（${cleaned.length}），每个字节需要两个十六进制字符`, cleaned.length)
  }
  const out = new Uint8Array(cleaned.length / 2)
  for (let i = 0; i < cleaned.length; i += 2) {
    const pair = cleaned.slice(i, i + 2)
    if (!/^[0-9a-fA-F]{2}$/.test(pair)) {
      throw new HexDecodeError(`无效的十六进制字符 “${cleaned[i]}”（清洗后位置 ${i}）`, i)
    }
    out[i / 2] = Number.parseInt(pair, 16)
  }
  return out
}

function indexOfByte(haystack: Uint8Array, byte: number, from: number): number {
  for (let i = from; i < haystack.length; i += 1) {
    if (haystack[i] === byte) return i
  }
  return -1
}

function hasNonWhitespace(bytes: Uint8Array): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!
    // Space, tab, LF, CR are the JSON/line whitespace we tolerate.
    if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) return true
  }
  return false
}

/* ------------------------------------------------------------------ */
/* Encoders and canonical fixtures                                     */
/* ------------------------------------------------------------------ */

/** Encode logical records as JSON Lines (one compact JSON value + LF each). */
export function encodeJsonl(records: readonly unknown[]): Uint8Array {
  const text = records.map((record) => JSON.stringify(record)).join('\n')
  return text.length ? textEncoder.encode(`${text}\n`) : new Uint8Array(0)
}

/**
 * Encode logical records as length-prefixed frames.
 * Prefix = uint32 big-endian of the UTF-8 body byte length; the prefix is not
 * included in the length.
 */
export function encodeLengthPrefixed(records: readonly unknown[]): Uint8Array {
  const parts: Uint8Array[] = []
  for (const record of records) {
    const body = textEncoder.encode(JSON.stringify(record))
    const prefix = new Uint8Array(4)
    new DataView(prefix.buffer).setUint32(0, body.length, false)
    parts.push(prefix, body)
  }
  return concatBytes(...parts)
}

/** The same three logical records used by the JSONL and LP default samples. */
export const sampleRecords: ParsedRecord[] = [
  // The real LF inside `text` is escaped by JSON.stringify as the two
  // characters `\n` in the wire body.
  { type: 'hello', text: '温度\n🌡️' },
  { type: 'metric', value: 23.4, unit: 'C' },
  { type: 'close', ok: true },
]

/** Default JSONL editor text: valid JSON Lines (in-string escape stays `\n`). */
export const sampleInput = `${sampleRecords.map((record) => JSON.stringify(record)).join('\n')}\n`

/** JSONL tail deliberately missing its terminating LF (truncation fixture). */
export const truncatedJsonlSample =
  '{"type":"hello","text":"跨块 UTF-8 🌡️"}\n{"type":"metric","value":23.4}'

/** Default LP editor content: the same records as {@link sampleInput}, framed. */
export const defaultLpHex = prettyHex(encodeLengthPrefixed(sampleRecords))

/**
 * Fixture A — frame bodies cross 8-byte chunk boundaries and the Chinese
 * character `块` (UTF-8 `E5 9D 97`) is split: chunk `[24,32)` ends with the
 * lead byte `E5`, chunk `[32,40)` begins with `9D 97`.
 *
 * Stream layout (84 bytes):
 *   frame #0 prefix @0..3  (declared 46) body @4..49
 *   frame #1 prefix @50..53 (declared 30) body @54..83
 */
export const crossSplitRecords: ParsedRecord[] = [
  { type: 'hello', text: '跨块 UTF-8 🌡️' },
  { type: 'metric', value: 23.4 },
]
export const crossSplitBytes = encodeLengthPrefixed(crossSplitRecords)
export const CROSS_SPLIT = {
  id: 'lp-cross-split',
  canonicalChunkSize: 8,
  streamLength: 84,
  expectedRecords: 2,
  expectedErrorOffset: null as number | null,
  frameRanges: [
    { index: 0, prefixStart: 0, bodyStart: 4, bodyEnd: 50, declaredLength: 46 },
    { index: 1, prefixStart: 50, bodyStart: 54, bodyEnd: 84, declaredLength: 30 },
  ],
  splitEvidence: { chunkOffset: 24, tailHex: 'e5', nextChunkOffset: 32, headHex: '9d97' },
} as const

/**
 * Fixture B — one `{"ok":true}` body is 11 UTF-8 bytes; with its 4-byte
 * prefix the frame is exactly 15 bytes = 3 × 5, so the body ends precisely
 * on a chunk boundary at offset 15.
 */
export const crossAlignBytes = encodeLengthPrefixed([{ ok: true }])
export const CROSS_ALIGN = {
  id: 'lp-cross-align',
  canonicalChunkSize: 5,
  streamLength: 15,
  expectedRecords: 1,
  expectedErrorOffset: null as number | null,
  frameRanges: [{ index: 0, prefixStart: 0, bodyStart: 4, bodyEnd: 15, declaredLength: 11 }],
} as const

/**
 * Fixture C — a valid frame followed by a frame whose prefix declares one
 * byte more than the actual body.
 *
 *   good frame #0: prefix @0..3 (`00 00 00 0D`, 13 B) body @4..16  (17 B total)
 *   bad  frame #1: prefix @17..20 (`00 00 00 0F`, declares 15)
 *                  actual body `{"type":"bad"}` is 14 B @21..34
 *   stream EOF = 35; declared frame end = 17 + 4 + 15 = 36 → missing 1 byte.
 *
 * The first frame is still delivered (record count = 1); the error offset
 * convention reports the expected declared end (36), with eofOffset 35.
 */
export function buildOverDeclaredBytes(): Uint8Array {
  const good = encodeLengthPrefixed([{ type: 'ok' }])
  const actualBody = textEncoder.encode(JSON.stringify({ type: 'bad' }))
  const inflatedPrefix = new Uint8Array(4)
  new DataView(inflatedPrefix.buffer).setUint32(0, actualBody.length + 1, false)
  return concatBytes(good, inflatedPrefix, actualBody)
}
export const overDeclaredBytes = buildOverDeclaredBytes()
export const OVER_DECLARED = {
  id: 'lp-over-declared',
  canonicalChunkSize: 7,
  sweepSizes: [1, 2, 3, 5, 7, 8, 13, 16],
  streamLength: 35,
  expectedRecords: 1,
  expectedErrorOffset: 36,
  expectedEofOffset: 35,
  expectedMissing: 1,
  badFramePrefixStart: 17,
  badBodyStart: 21,
  declaredLength: 15,
  actualBodyLength: 14,
} as const

export type WorkbenchFixture = {
  id: string
  label: string
  hint: string
  bytes: Uint8Array
  chunkSize: number
}

/** Fixture buttons shown in LP mode. */
export const workbenchFixtures: WorkbenchFixture[] = [
  {
    id: CROSS_SPLIT.id,
    label: '跨块汉字',
    hint: '8B 切块：帧体跨边界，“块”字三字节被切开',
    bytes: crossSplitBytes,
    chunkSize: CROSS_SPLIT.canonicalChunkSize,
  },
  {
    id: CROSS_ALIGN.id,
    label: '体尾对齐',
    hint: '5B 切块：15B 整帧恰好在块边界结束',
    bytes: crossAlignBytes,
    chunkSize: CROSS_ALIGN.canonicalChunkSize,
  },
  {
    id: OVER_DECLARED.id,
    label: '声明多 1 字节',
    hint: '第二帧长度声明 15，实际体 14；记录数 1，错误偏移 36',
    bytes: overDeclaredBytes,
    chunkSize: OVER_DECLARED.canonicalChunkSize,
  },
]

/* ------------------------------------------------------------------ */
/* JSON Lines parser (byte-line framing)                              */
/* ------------------------------------------------------------------ */

export function parseJsonlBytes(input: Uint8Array, chunkSize: number): ParseResult {
  const records: ParsedRecord[] = []
  const trace: TraceRow[] = []
  const total = input.length
  let carry: Uint8Array = new Uint8Array(0)
  let carryBase = 0
  let lineIndex = 0
  let chunkCount = 0
  let error: string | null = null
  let errorOffset: number | null = null
  let errorDetail: ParseErrorDetail | null = null
  let stopped = false

  const pushRow = (row: Omit<TraceRow, 'index'>): TraceRow => {
    const full: TraceRow = { ...row, index: trace.length }
    trace.push(full)
    return full
  }

  for (let offset = 0; offset < total && !stopped; offset += chunkSize) {
    chunkCount += 1
    const chunk = input.subarray(offset, Math.min(total, offset + chunkSize))
    const carryBefore = carry.length
    const merged = concatBytes(carry, chunk)
    let consumed = 0
    let parsedLinesInChunk = 0
    let failure: ParseErrorDetail | null = null

    let newline = indexOfByte(merged, 0x0a, consumed)
    while (newline !== -1) {
      const lineBytes = merged.subarray(consumed, newline)
      const lineStartAbs = carryBase + consumed
      const lineEndAbs = carryBase + newline

      if (hasNonWhitespace(lineBytes)) {
        let text: string
        try {
          text = fatalUtf8Decoder.decode(lineBytes)
        } catch {
          failure = {
            kind: 'bad-utf8',
            offset: lineStartAbs,
            message: `JSONL 第 ${lineIndex + 1} 行不是合法 UTF-8（行起始字节 ${lineStartAbs}）`,
          }
          break
        }
        let value: unknown
        try {
          value = JSON.parse(text)
        } catch (caught) {
          const reason = caught instanceof Error ? caught.message : String(caught)
          failure = {
            kind: 'jsonl',
            offset: lineStartAbs,
            message: `JSONL 第 ${lineIndex + 1} 行 JSON 无效（行起始字节 ${lineStartAbs}）：${reason}`,
          }
          break
        }
        records.push(value as ParsedRecord)
        parsedLinesInChunk += 1
      }

      lineIndex += 1
      consumed = newline + 1
      newline = indexOfByte(merged, 0x0a, consumed)
    }

    if (failure) {
      error = failure.message
      errorOffset = failure.offset
      errorDetail = failure
      pushRow({
        event: 'chunk',
        offset,
        chunkEnd: offset + chunk.length,
        bytes: chunk.length,
        hex: bytesToHex(chunk),
        state: 'ERROR',
        output: failure.message,
        crossChunk: carryBefore > 0,
        jsonlLine: { index: lineIndex, lineStart: carryBase + consumed, lineEnd: carryBase + merged.length, byteLength: merged.length - consumed, complete: false },
      })
      stopped = true
      break
    }

    carry = merged.slice(consumed)
    carryBase += consumed

    const activeLine: JsonlLineView | null =
      carry.length > 0 && hasNonWhitespace(carry)
        ? { index: lineIndex, lineStart: carryBase, lineEnd: carryBase + carry.length, byteLength: carry.length, complete: false }
        : null

    pushRow({
      event: 'chunk',
      offset,
      chunkEnd: offset + chunk.length,
      bytes: chunk.length,
      hex: bytesToHex(chunk),
      state: carry.length > 0 ? `LINE BUFFER ${carry.length}B` : 'LINE BOUNDARY',
      output:
        parsedLinesInChunk > 0
          ? `+${parsedLinesInChunk} 行 → ${records.length} records`
          : carry.length > 0
            ? `部分行已缓冲 ${carry.length}B（等待 LF）`
            : '无完整行',
      crossChunk: carryBefore > 0,
      jsonlLine: activeLine,
      spanLabel: activeLine ? `line#${activeLine.index} [${activeLine.lineStart},${activeLine.lineEnd})` : undefined,
    })
  }

  if (!stopped) {
    if (carry.length > 0 && hasNonWhitespace(carry)) {
      const lineStartAbs = carryBase
      let detail: ParseErrorDetail
      try {
        fatalUtf8Decoder.decode(carry)
        // Strict JSON Lines grammar: a non-empty tail without LF is incomplete,
        // even if its text happens to parse as JSON.
        detail = {
          kind: 'jsonl',
          offset: total,
          eofOffset: total,
          message: `末尾记录缺少换行分隔符：非空尾行从字节 ${lineStartAbs} 开始，EOF @ ${total}（错误偏移 ${total}）`,
        }
      } catch {
        detail = {
          kind: 'bad-utf8',
          offset: lineStartAbs,
          eofOffset: total,
          message: `末尾行包含不完整的 UTF-8 序列（行起始字节 ${lineStartAbs}，EOF @ ${total}）`,
        }
      }
      error = detail.message
      errorOffset = detail.offset
      errorDetail = detail
      pushRow({
        event: 'flush',
        offset: total,
        chunkEnd: total,
        bytes: 0,
        hex: '',
        state: 'TRUNCATED',
        output: detail.message,
        crossChunk: true,
        jsonlLine: { index: lineIndex, lineStart: lineStartAbs, lineEnd: total, byteLength: carry.length, complete: false },
      })
    } else {
      pushRow({
        event: 'flush',
        offset: total,
        chunkEnd: total,
        bytes: 0,
        hex: '',
        state: 'END',
        output: `${records.length} records complete · ${total} bytes`,
        crossChunk: false,
      })
    }
  }

  return {
    mode: 'jsonl',
    byteLength: total,
    records,
    trace,
    frames: [],
    error,
    errorOffset,
    errorDetail,
    decoded: lenientUtf8Decoder.decode(input),
    chunkCount,
  }
}

/**
 * Lenient one-shot JSONL read for editor helpers (e.g. converting the current
 * JSONL text into LP frames): non-empty lines are parsed even without a
 * trailing LF. Returns the first parse error with its line number.
 */
export function parseJsonLinesLoose(text: string): { records: ParsedRecord[]; error: string | null } {
  const records: ParsedRecord[] = []
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim()
    if (!line) continue
    try {
      records.push(JSON.parse(line) as ParsedRecord)
    } catch (caught) {
      const reason = caught instanceof Error ? caught.message : String(caught)
      return { records, error: `第 ${i + 1} 行 JSON 无效：${reason}` }
    }
  }
  return { records, error: null }
}

/* ------------------------------------------------------------------ */
/* Length-prefixed parser (4-byte uint32 BE)                           */
/* ------------------------------------------------------------------ */

export function parseLengthPrefixed(input: Uint8Array, chunkSize: number): ParseResult {
  const records: ParsedRecord[] = []
  const frames: CompletedLPFrame[] = []
  const trace: TraceRow[] = []
  const total = input.length

  // Raw bytes of the frame currently being assembled (prefix + body so far).
  let frameBuffer: Uint8Array = new Uint8Array(0)
  let frameStartAbs = 0
  let headerParsed = false
  let declared: number | null = null
  let frameIndex = 0
  let chunkCount = 0
  let error: string | null = null
  let errorOffset: number | null = null
  let errorDetail: ParseErrorDetail | null = null
  let stopped = false
  let lastSnapshot: LPFrameSnapshot | null = null

  const snapshot = (phaseOverride?: LPPhase): LPFrameSnapshot => {
    const prefixHave = headerParsed ? 4 : Math.min(4, frameBuffer.length)
    const bodyReceived = headerParsed ? Math.max(0, frameBuffer.length - 4) : 0
    const phase: LPPhase =
      phaseOverride ??
      (error ? 'ERROR' : frameBuffer.length === 0 ? 'IDLE' : headerParsed ? 'BODY' : 'PREFIX')
    return {
      phase,
      frameIndex,
      prefixHave,
      prefixStart: frameStartAbs,
      declaredLength: declared,
      bodyStart: headerParsed ? frameStartAbs + 4 : null,
      bodyReceived,
      bodyEnd: headerParsed && declared !== null ? frameStartAbs + 4 + declared : null,
      missing: headerParsed && declared !== null ? Math.max(0, declared - bodyReceived) : null,
    }
  }

  const currentView = (): LPFrameView => ({
    index: frameIndex,
    prefixStart: frameStartAbs,
    prefixEnd: frameStartAbs + 4,
    bodyStart: frameStartAbs + 4,
    bodyEnd: declared !== null ? frameStartAbs + 4 + declared : null,
    declaredLength: declared,
    received: headerParsed ? Math.max(0, frameBuffer.length - 4) : 0,
    complete: false,
  })

  const pushRow = (row: Omit<TraceRow, 'index'>): TraceRow => {
    const full: TraceRow = { ...row, index: trace.length }
    trace.push(full)
    return full
  }

  for (let offset = 0; offset < total && !stopped; offset += chunkSize) {
    chunkCount += 1
    const chunk = input.subarray(offset, Math.min(total, offset + chunkSize))
    const before = snapshot()
    const frameInProgressAtBoundary =
      before.phase === 'BODY' || (before.phase === 'PREFIX' && before.prefixHave > 0)

    frameBuffer = concatBytes(frameBuffer, chunk)
    const completedHere: CompletedLPFrame[] = []
    let failure: ParseErrorDetail | null = null

    // Extract every complete frame contained in the accumulated buffer.
    while (!failure) {
      if (!headerParsed) {
        if (frameBuffer.length < 4) break
        declared = new DataView(frameBuffer.buffer, frameBuffer.byteOffset, 4).getUint32(0, false)
        headerParsed = true
      }
      const frameTotal = 4 + (declared ?? 0)
      if (frameBuffer.length < frameTotal) break

      const bodyBytes = frameBuffer.subarray(4, frameTotal)
      let text: string
      try {
        text = fatalUtf8Decoder.decode(bodyBytes)
      } catch {
        failure = {
          kind: 'bad-utf8',
          offset: frameStartAbs + 4,
          frameIndex,
          message: `帧 #${frameIndex} 体不是合法 UTF-8（body @${frameStartAbs + 4}，声明 ${declared} B）`,
        }
        break
      }

      let value: unknown
      try {
        value = JSON.parse(text)
      } catch (caught) {
        const reason = caught instanceof Error ? caught.message : String(caught)
        failure = {
          kind: 'bad-json',
          offset: frameStartAbs + 4,
          frameIndex,
          message: `帧 #${frameIndex} 体不是单个 JSON 值（body 范围 [${frameStartAbs + 4},${frameStartAbs + frameTotal})）：${reason}`,
        }
        break
      }

      const completed: CompletedLPFrame = {
        index: frameIndex,
        prefixStart: frameStartAbs,
        prefixEnd: frameStartAbs + 4,
        bodyStart: frameStartAbs + 4,
        bodyEnd: frameStartAbs + frameTotal,
        declaredLength: declared ?? 0,
        record: value as ParsedRecord,
      }
      frames.push(completed)
      records.push(completed.record)
      completedHere.push(completed)

      // Consume the whole frame; leftover bytes start the next frame.
      frameBuffer = frameBuffer.slice(frameTotal)
      frameStartAbs += frameTotal
      frameIndex += 1
      headerParsed = false
      declared = null
    }

    const after = snapshot(failure ? 'ERROR' : undefined)
    lastSnapshot = after

    if (failure) {
      error = failure.message
      errorOffset = failure.offset
      errorDetail = failure
      pushRow({
        event: 'chunk',
        offset,
        chunkEnd: offset + chunk.length,
        bytes: chunk.length,
        hex: bytesToHex(chunk),
        state: 'ERROR',
        output: failure.message,
        crossChunk: frameInProgressAtBoundary,
        lpFrame: currentView(),
        lpBefore: before,
        lpAfter: after,
        spanLabel: `frame#${frameIndex} error`,
      })
      stopped = true
      break
    }

    let state: string
    let output: string
    if (completedHere.length > 0) {
      const nextPhase = after.phase
      state =
        completedHere.length === 1
          ? `FRAME #${completedHere[0]!.index} COMPLETE` +
            (nextPhase === 'IDLE' ? ' · BOUNDARY' : ` → ${nextPhase}`)
          : `${completedHere.length} FRAMES COMPLETE` + (nextPhase === 'IDLE' ? ' · BOUNDARY' : ` → ${nextPhase}`)
      output = completedHere
        .map((frame) => `#${frame.index} body [${frame.bodyStart},${frame.bodyEnd}) ${frame.declaredLength}B`)
        .join(' ; ')
    } else if (after.phase === 'PREFIX') {
      state = `PREFIX ${after.prefixHave}/4`
      output = `等待长度前缀其余 ${4 - after.prefixHave} 字节`
    } else if (after.phase === 'BODY') {
      state = `BODY ${after.bodyReceived}/${after.declaredLength}`
      output = `等待帧体其余 ${after.missing ?? 0} 字节（汉字按 UTF-8 字节计数）`
    } else {
      state = 'FRAME BOUNDARY'
      output = `缓冲区为空 · ${records.length} frames`
    }

    pushRow({
      event: 'chunk',
      offset,
      chunkEnd: offset + chunk.length,
      bytes: chunk.length,
      hex: bytesToHex(chunk),
      state,
      output,
      crossChunk: frameInProgressAtBoundary,
      lpFrame: currentView(),
      lpBefore: before,
      lpAfter: after,
      spanLabel:
        after.phase === 'PREFIX'
          ? `frame#${frameIndex} prefix [${frameStartAbs},${frameStartAbs + 4})`
          : after.phase === 'BODY' && declared !== null
            ? `frame#${frameIndex} body [${frameStartAbs + 4},${frameStartAbs + 4 + declared}) ${after.bodyReceived}/${declared}B`
            : `frame boundary @${frameStartAbs}`,
    })
  }

  if (!stopped) {
    if (frameBuffer.length > 0) {
      if (!headerParsed) {
        const have = frameBuffer.length
        const expectedEnd = frameStartAbs + 4
        const detail: ParseErrorDetail = {
          kind: 'short-prefix',
          offset: expectedEnd,
          eofOffset: total,
          missing: 4 - have,
          frameIndex,
          message: `帧 #${frameIndex} 的 4 字节长度前缀不完整：前缀 @${frameStartAbs} 仅收到 ${have}/4 字节，期望前缀结束偏移 ${expectedEnd}，流结束 @${total}`,
        }
        error = detail.message
        errorOffset = detail.offset
        errorDetail = detail
        const finalSnapshot = snapshot('ERROR')
        pushRow({
          event: 'flush',
          offset: total,
          chunkEnd: total,
          bytes: 0,
          hex: '',
          state: 'TRUNCATED / PREFIX',
          output: detail.message,
          crossChunk: true,
          lpFrame: currentView(),
          lpBefore: lastSnapshot,
          lpAfter: finalSnapshot,
        })
      } else {
        const received = Math.max(0, frameBuffer.length - 4)
        const missing = (declared ?? 0) - received
        const expectedEnd = frameStartAbs + 4 + (declared ?? 0)
        const detail: ParseErrorDetail = {
          kind: 'short-body',
          offset: expectedEnd,
          eofOffset: total,
          missing,
          frameIndex,
          message: `帧 #${frameIndex} 声明体长 ${declared}B（前缀 @${frameStartAbs}），EOF 前仅收到 ${received}B，缺 ${missing}B；期望帧结束偏移 ${expectedEnd}，流结束 @${total}（错误偏移 ${expectedEnd}）`,
        }
        error = detail.message
        errorOffset = detail.offset
        errorDetail = detail
        const finalSnapshot = snapshot('ERROR')
        pushRow({
          event: 'flush',
          offset: total,
          chunkEnd: total,
          bytes: 0,
          hex: '',
          state: 'TRUNCATED / BODY',
          output: detail.message,
          crossChunk: true,
          lpFrame: currentView(),
          lpBefore: lastSnapshot,
          lpAfter: finalSnapshot,
        })
      }
    } else {
      const finalSnapshot = snapshot('IDLE')
      pushRow({
        event: 'flush',
        offset: total,
        chunkEnd: total,
        bytes: 0,
        hex: '',
        state: 'END',
        output: `${records.length} frame(s) complete · ${total} bytes`,
        crossChunk: false,
        lpFrame: null,
        lpBefore: lastSnapshot,
        lpAfter: finalSnapshot,
      })
    }
  }

  return {
    mode: 'lp4be',
    byteLength: total,
    records,
    trace,
    frames,
    error,
    errorOffset,
    errorDetail,
    decoded: '',
    chunkCount,
  }
}

/** Parse LP content from the editor's hex text, turning hex mistakes into results. */
export function parseLengthPrefixedHex(hexText: string, chunkSize: number): ParseResult {
  try {
    return parseLengthPrefixed(hexToBytes(hexText), chunkSize)
  } catch (caught) {
    const offset = caught instanceof HexDecodeError ? caught.offset : 0
    const message = caught instanceof Error ? caught.message : String(caught)
    const row: TraceRow = {
      index: 0,
      event: 'hex-error',
      offset,
      chunkEnd: offset,
      bytes: 0,
      hex: '',
      state: 'HEX ERROR',
      output: message,
      crossChunk: false,
    }
    return {
      mode: 'lp4be',
      byteLength: 0,
      records: [],
      trace: [row],
      frames: [],
      error: message,
      errorOffset: offset,
      errorDetail: { kind: 'hex', offset, message },
      decoded: '',
      chunkCount: 0,
    }
  }
}

/** Mode-dispatching entry point used by the workbench editor. */
export function parseWorkbench(mode: FrameMode, text: string, chunkSize: number): ParseResult {
  if (mode === 'jsonl') {
    return parseJsonlBytes(textEncoder.encode(text), chunkSize)
  }
  return parseLengthPrefixedHex(text, chunkSize)
}

/**
 * Legacy entry point from the first annotation snapshot: parse a JSON Lines
 * string at a fixed chunk size.
 */
export function parseChunks(input: string, chunkSize: number): ParseResult {
  return parseJsonlBytes(textEncoder.encode(input), chunkSize)
}

/** Legacy partition-signature helper for JSON Lines strings. */
export function partitionSignature(input: string, sizes: number[]): string {
  return sizes
    .map((size) => {
      const result = parseChunks(input, size)
      return result.error ?? JSON.stringify(result.records)
    })
    .join('|')
}

/* ------------------------------------------------------------------ */
/* Same-content JSONL vs LP comparison                                 */
/* ------------------------------------------------------------------ */

export type EncodingRun = {
  encoding: 'jsonl' | 'lp4be'
  bytes: number
  chunkCount: number
  records: number
  error: string | null
  errorOffset: number | null
  result: ParseResult
}

export type EncodingComparison = {
  records: ParsedRecord[]
  chunkSize: number
  jsonl: EncodingRun
  lp: EncodingRun
  match: boolean
}

/** Encode one logical record set both ways and run both chunked parsers. */
export function compareEncodings(records: readonly unknown[], chunkSize: number): EncodingComparison {
  const jsonlBytes = encodeJsonl(records)
  const lpBytes = encodeLengthPrefixed(records)
  const jsonlResult = parseJsonlBytes(jsonlBytes, chunkSize)
  const lpResult = parseLengthPrefixed(lpBytes, chunkSize)
  const match =
    jsonlResult.error === null &&
    lpResult.error === null &&
    JSON.stringify(jsonlResult.records) === JSON.stringify(lpResult.records)
  return {
    records: records as ParsedRecord[],
    chunkSize,
    jsonl: {
      encoding: 'jsonl',
      bytes: jsonlBytes.length,
      chunkCount: jsonlResult.chunkCount,
      records: jsonlResult.records.length,
      error: jsonlResult.error,
      errorOffset: jsonlResult.errorOffset,
      result: jsonlResult,
    },
    lp: {
      encoding: 'lp4be',
      bytes: lpBytes.length,
      chunkCount: lpResult.chunkCount,
      records: lpResult.records.length,
      error: lpResult.error,
      errorOffset: lpResult.errorOffset,
      result: lpResult,
    },
    match,
  }
}

/* ------------------------------------------------------------------ */
/* Canonical acceptance checks (UI checklist + scripts/verify-framing)  */
/* ------------------------------------------------------------------ */

export type CheckRun = {
  chunkSize: number
  records: number
  errorOffset: number | null
  error: string | null
}

export type CheckOutcome = {
  caseId: string
  title: string
  scenario: string
  canonicalChunkSize: number
  expectedRecords: number
  expectedErrorOffset: number | null
  passed: boolean
  canonical: CheckRun
  runs: CheckRun[]
  evidence: string
}

function runCheck(
  caseId: string,
  title: string,
  scenario: string,
  bytes: Uint8Array,
  canonicalChunkSize: number,
  chunkSizes: number[],
  expectedRecords: number,
  expectedErrorOffset: number | null,
  evidence: string,
): CheckOutcome {
  const runs: CheckRun[] = chunkSizes.map((chunkSize) => {
    const result = parseLengthPrefixed(bytes, chunkSize)
    return {
      chunkSize,
      records: result.records.length,
      errorOffset: result.errorOffset,
      error: result.error,
    }
  })
  const canonical = runs.find((run) => run.chunkSize === canonicalChunkSize) ?? runs[0]!
  const countsStable = runs.every((run) => run.records === expectedRecords)
  const offsetsStable = runs.every((run) => run.errorOffset === expectedErrorOffset)
  const passed = countsStable && offsetsStable
  return {
    caseId,
    title,
    scenario,
    canonicalChunkSize,
    expectedRecords,
    expectedErrorOffset,
    passed,
    canonical,
    runs,
    evidence,
  }
}

/**
 * Execute the required acceptance matrix:
 *  1. frame body crossing a chunk boundary with a split Chinese character;
 *  2. body end exactly aligned to a chunk boundary;
 *  3. declared length one byte too large → record count + error offset;
 *  4. JSONL vs LP parity over the same logical records across chunk sizes.
 */
export function runSelfCheck(): CheckOutcome[] {
  const outcomes: CheckOutcome[] = []

  // Case 1: cross-chunk body + split multibyte character.
  {
    const sizes = [1, 2, 3, 5, 8, 13]
    const outcome = runCheck(
      CROSS_SPLIT.id,
      '帧体跨块 · 汉字被切开',
      '4B 前缀 + 46B/30B 两帧；8B 切块时“块”字 E5|9D 97 跨块，不得提前结束',
      crossSplitBytes,
      CROSS_SPLIT.canonicalChunkSize,
      sizes,
      CROSS_SPLIT.expectedRecords,
      CROSS_SPLIT.expectedErrorOffset,
      '帧范围 #0 [4,50) 46B · #1 前缀@50 体[54,84) 30B；块[24,32) 尾字节 e5，块[32,40) 首字节 9d 97',
    )
    const at8 = parseLengthPrefixed(crossSplitBytes, 8)
    const row24 = at8.trace.find((row) => row.offset === CROSS_SPLIT.splitEvidence.chunkOffset)
    const row32 = at8.trace.find((row) => row.offset === CROSS_SPLIT.splitEvidence.nextChunkOffset)
    const hex24 = (row24?.hex ?? '').replaceAll(' ', '')
    const hex32 = (row32?.hex ?? '').replaceAll(' ', '')
    const splitOk =
      hex24.endsWith(CROSS_SPLIT.splitEvidence.tailHex) &&
      hex32.startsWith(CROSS_SPLIT.splitEvidence.headHex) &&
      at8.frames.length === 2 &&
      at8.frames[0]!.bodyEnd === CROSS_SPLIT.frameRanges[0]!.bodyEnd &&
      at8.frames[1]!.bodyStart === CROSS_SPLIT.frameRanges[1]!.bodyStart &&
      at8.frames[1]!.bodyEnd === CROSS_SPLIT.frameRanges[1]!.bodyEnd
    outcomes.push({ ...outcome, passed: outcome.passed && splitOk })
  }

  // Case 2: frame ends exactly on a chunk boundary.
  {
    const sizes = [1, 2, 4, 5, 10]
    const outcome = runCheck(
      CROSS_ALIGN.id,
      '帧体长度恰好对齐块边界',
      '{"ok":true} 体 11B + 前缀 4B = 15B，chunk=5 时末块 [10,15) 恰好在帧尾结束',
      crossAlignBytes,
      CROSS_ALIGN.canonicalChunkSize,
      sizes,
      CROSS_ALIGN.expectedRecords,
      CROSS_ALIGN.expectedErrorOffset,
      '帧范围 [0,15)：前缀[0,4) 体[4,15)；15 % 5 = 0，末块 chunkEnd=15',
    )
    const at5 = parseLengthPrefixed(crossAlignBytes, 5)
    const lastChunk = at5.trace.filter((row) => row.event === 'chunk').at(-1)
    const alignOk =
      at5.frames[0]!.bodyEnd === CROSS_ALIGN.frameRanges[0]!.bodyEnd &&
      lastChunk?.chunkEnd === CROSS_ALIGN.streamLength &&
      CROSS_ALIGN.streamLength % CROSS_ALIGN.canonicalChunkSize === 0
    outcomes.push({ ...outcome, passed: outcome.passed && alignOk })
  }

  // Case 3: declared length is one byte too large.
  {
    const outcome = runCheck(
      OVER_DECLARED.id,
      '声明长度多 1 字节',
      '首帧完好（1 条记录）；第二帧声明 15B、实际体 14B，EOF 35 vs 期望帧结束 36',
      overDeclaredBytes,
      OVER_DECLARED.canonicalChunkSize,
      [...OVER_DECLARED.sweepSizes],
      OVER_DECLARED.expectedRecords,
      OVER_DECLARED.expectedErrorOffset,
      '记录数恒为 1；错误偏移恒为 36（期望帧结束）；errorDetail.missing=1、eofOffset=35',
    )
    const at7 = parseLengthPrefixed(overDeclaredBytes, OVER_DECLARED.canonicalChunkSize)
    const detailOk =
      at7.errorDetail?.kind === 'short-body' &&
      at7.errorDetail.missing === OVER_DECLARED.expectedMissing &&
      at7.errorDetail.eofOffset === OVER_DECLARED.expectedEofOffset &&
      at7.errorOffset === OVER_DECLARED.expectedErrorOffset &&
      at7.records.length === OVER_DECLARED.expectedRecords
    outcomes.push({ ...outcome, passed: outcome.passed && detailOk })
  }

  // Case 4: JSONL vs LP parity over identical logical records.
  {
    const sizes = [1, 2, 3, 5, 8, 13]
    const runs = sizes.map((chunkSize) => {
      const jsonl = parseJsonlBytes(encodeJsonl(sampleRecords), chunkSize)
      const lp = parseLengthPrefixed(encodeLengthPrefixed(sampleRecords), chunkSize)
      const same =
        jsonl.error === null &&
        lp.error === null &&
        JSON.stringify(jsonl.records) === JSON.stringify(lp.records)
      return { chunkSize, records: lp.records.length, errorOffset: lp.errorOffset, error: same ? null : 'divergence' }
    })
    const canonical = runs.find((run) => run.chunkSize === 5)!
    const passed = runs.every((run) => run.error === null && run.records === sampleRecords.length)
    outcomes.push({
      caseId: 'jsonl-lp-parity',
      title: 'JSON Lines ↔ 长度前缀 同内容对照',
      scenario: '同一组 3 条记录分别编码为 JSONL 与 LP4BE，跨 6 种切块大小记录序列必须逐项一致',
      canonicalChunkSize: 5,
      expectedRecords: sampleRecords.length,
      expectedErrorOffset: null,
      passed,
      canonical,
      runs,
      evidence: '两种编码均得到 3 条记录且 JSON 序列完全相同；长度前缀按 UTF-8 字节计数',
    })
  }

  return outcomes
}
