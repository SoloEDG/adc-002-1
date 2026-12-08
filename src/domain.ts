export type ParsedRecord = { type: string; [key: string]: unknown }
export type TraceRow = { offset: number; bytes: number; state: string; output: string }
export type ParseResult = { records: ParsedRecord[]; trace: TraceRow[]; error: string | null; decoded: string }

export const sampleInput = '{"type":"hello","text":"温度\n🌡️"}\n{"type":"metric","value":23.4,"unit":"C"}\n{"type":"close","ok":true}\n'

export function parseChunks(input: string, chunkSize: number): ParseResult {
  const bytes = new TextEncoder().encode(input)
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const records: ParsedRecord[] = []
  const trace: TraceRow[] = []
  let buffer = ''
  let decoded = ''
  let error: string | null = null
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.slice(offset, Math.min(bytes.length, offset + chunkSize))
    try {
      const text = decoder.decode(slice, { stream: true })
      decoded += text
      buffer += text
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        records.push(JSON.parse(line) as ParsedRecord)
      }
      trace.push({ offset, bytes: slice.length, state: buffer ? 'CONTINUE / buffered' : 'RECORD BOUNDARY', output: records.length ? `${records.length} records` : 'no complete record' })
    } catch (caught) {
      error = caught instanceof Error ? `byte ${offset}: ${caught.message}` : `byte ${offset}: decode failed`
      trace.push({ offset, bytes: slice.length, state: 'ERROR', output: error })
      return { records, trace, error, decoded }
    }
  }
  try {
    const tail = decoder.decode()
    decoded += tail
    buffer += tail
    if (buffer.trim()) error = `truncated final record at byte ${bytes.length}`
  } catch {
    error = `incomplete UTF-8 sequence at byte ${bytes.length}`
  }
  trace.push({ offset: bytes.length, bytes: 0, state: error ? 'TRUNCATED' : 'END', output: error ?? `${records.length} records complete` })
  return { records, trace, error, decoded }
}

export function partitionSignature(input: string, sizes: number[]): string {
  return sizes.map((size) => {
    const result = parseChunks(input, size)
    return result.error ?? JSON.stringify(result.records)
  }).join('|')
}
