/**
 * Acceptance verification for the length-prefixed framing workbench.
 *
 * Run:  npm run verify
 *   (or) node --experimental-strip-types scripts/verify-framing.ts
 *
 * It checks the exact scenarios from the task:
 *   1. frame body length crossing a chunk boundary, with a Chinese character
 *      split across chunks — record count and retained ranges;
 *   2. frame body ending exactly on a chunk boundary — record count;
 *   3. declared length one byte larger than the body — record count AND the
 *      precise error offset (expected declared frame end = 36, EOF = 35);
 *   4. JSON Lines vs length-prefixed input over the same logical records —
 *      identical record sequences across chunk sizes.
 */
import assert from 'node:assert/strict'
import {
  runSelfCheck,
  parseLengthPrefixed,
  parseJsonlBytes,
  encodeJsonl,
  encodeLengthPrefixed,
  sampleRecords,
  crossSplitBytes,
  crossAlignBytes,
  overDeclaredBytes,
  CROSS_SPLIT,
  CROSS_ALIGN,
  OVER_DECLARED,
  hexToBytes,
  parseLengthPrefixedHex,
} from '../src/domain.ts'

let failures = 0
function check(name, fn) {
  try {
    fn()
    console.log(`  ✓ ${name}`)
  } catch (error) {
    failures += 1
    console.error(`  ✗ ${name}`)
    console.error(`    ${error instanceof Error ? error.message : String(error)}`)
  }
}

console.log('\n[1] 规定样例矩阵 runSelfCheck()')
const outcomes = runSelfCheck()
for (const outcome of outcomes) {
  console.log(
    `  ${outcome.passed ? 'PASS' : 'FAIL'} ${outcome.caseId} ` +
      `(canonical ${outcome.canonicalChunkSize}B → records=${outcome.canonical.records}, ` +
      `errorOffset=${outcome.canonical.errorOffset ?? '—'})`,
  )
  assert.ok(outcome.passed, `${outcome.caseId} 未通过：${outcome.evidence}`)
}

console.log('\n[2] 跨块汉字样例（chunk=8）：记录数 = 2，汉字跨块不提前结束')
check('两条帧全部解析，记录数为 2', () => {
  const result = parseLengthPrefixed(crossSplitBytes, CROSS_SPLIT.canonicalChunkSize)
  assert.equal(result.error, null)
  assert.equal(result.records.length, CROSS_SPLIT.expectedRecords)
  assert.deepEqual(
    result.frames.map((f) => [f.index, f.prefixStart, f.bodyStart, f.bodyEnd, f.declaredLength]),
    CROSS_SPLIT.frameRanges.map((f) => [f.index, f.prefixStart, f.bodyStart, f.bodyEnd, f.declaredLength]),
  )
})
check('“块”字 UTF-8 序列恰好被块边界切开（E5 | 9D 97）', () => {
  const result = parseLengthPrefixed(crossSplitBytes, 8)
  const before = result.trace.find((row) => row.offset === CROSS_SPLIT.splitEvidence.chunkOffset)
  const after = result.trace.find((row) => row.offset === CROSS_SPLIT.splitEvidence.nextChunkOffset)
  assert.ok(before && after, '缺少跨块相邻轨迹行')
  assert.equal(before.hex.replaceAll(' ', '').endsWith(CROSS_SPLIT.splitEvidence.tailHex), true)
  assert.equal(after.hex.replaceAll(' ', '').startsWith(CROSS_SPLIT.splitEvidence.headHex), true)
  // The after-state of the [24,32) row: frame #0 buffer covers offsets 0..31,
  // so the body (starts at 4) has 32 - 4 = 28 bytes assembled.
  assert.equal(before.lpAfter?.phase, 'BODY')
  assert.equal(before.lpAfter?.bodyReceived, 28)
})
check('跨块前后帧状态被保留（before/after 快照非空且帧号一致）', () => {
  const result = parseLengthPrefixed(crossSplitBytes, 8)
  const crossing = result.trace.find((row) => row.crossChunk && row.lpBefore && row.lpAfter)
  assert.ok(crossing, '至少存在一行带 before/after 帧状态的跨块轨迹')
  assert.equal(crossing.lpBefore?.frameIndex, crossing.lpAfter?.frameIndex)
  assert.ok((crossing.lpAfter?.bodyReceived ?? 0) >= (crossing.lpBefore?.bodyReceived ?? 0))
})

console.log('\n[3] 体尾恰好对齐块边界（chunk=5）：记录数 = 1')
check('15B 整帧 = 3 × 5，末块恰好在帧尾结束', () => {
  const result = parseLengthPrefixed(crossAlignBytes, CROSS_ALIGN.canonicalChunkSize)
  assert.equal(result.error, null)
  assert.equal(result.records.length, CROSS_ALIGN.expectedRecords)
  assert.equal(result.frames[0]?.bodyEnd, CROSS_ALIGN.frameRanges[0].bodyEnd)
  assert.equal(CROSS_ALIGN.streamLength % CROSS_ALIGN.canonicalChunkSize, 0)
  const lastChunk = result.trace.filter((row) => row.event === 'chunk').at(-1)
  assert.equal(lastChunk?.chunkEnd, CROSS_ALIGN.streamLength)
})

console.log('\n[4] 声明长度多 1 字节：记录数 = 1，错误偏移 = 36')
for (const size of OVER_DECLARED.sweepSizes) {
  check(`chunk=${size}B 时记录数与错误偏移保持不变`, () => {
    const result = parseLengthPrefixed(overDeclaredBytes, size)
    assert.equal(result.records.length, OVER_DECLARED.expectedRecords, '应保留第一条完好帧')
    assert.equal(result.errorOffset, OVER_DECLARED.expectedErrorOffset)
    assert.equal(result.errorDetail?.kind, 'short-body')
    assert.equal(result.errorDetail?.missing, OVER_DECLARED.expectedMissing)
    assert.equal(result.errorDetail?.eofOffset, OVER_DECLARED.expectedEofOffset)
    assert.match(result.error ?? '', /错误偏移 36/)
  })
}
check('十六进制入口同样得到偏移 36', () => {
  const hex = [...overDeclaredBytes].map((b) => b.toString(16).padStart(2, '0')).join(' ')
  const result = parseLengthPrefixedHex(hex, OVER_DECLARED.canonicalChunkSize)
  assert.equal(result.records.length, 1)
  assert.equal(result.errorOffset, 36)
})

console.log('\n[5] JSON Lines 与长度前缀同内容对照')
for (const size of [1, 2, 3, 5, 8, 13]) {
  check(`chunk=${size}B：两种编码记录序列逐项一致（3 条）`, () => {
    const jsonl = parseJsonlBytes(encodeJsonl(sampleRecords), size)
    const lp = parseLengthPrefixed(encodeLengthPrefixed(sampleRecords), size)
    assert.equal(jsonl.error, null)
    assert.equal(lp.error, null)
    assert.equal(jsonl.records.length, 3)
    assert.deepEqual(jsonl.records, lp.records)
  })
}
check('长度前缀不计入帧体：默认三帧声明长度之和 = 各 JSON 体 UTF-8 字节之和', () => {
  const lp = parseLengthPrefixed(encodeLengthPrefixed(sampleRecords), 16)
  const bodyBytes = sampleRecords.reduce((sum, record) => sum + new TextEncoder().encode(JSON.stringify(record)).length, 0)
  assert.equal(lp.frames.reduce((sum, frame) => sum + frame.declaredLength, 0), bodyBytes)
  assert.equal(lp.byteLength, bodyBytes + 4 * sampleRecords.length)
})

console.log('\n[6] 模式切换缓冲隔离：两次解析各自新建装配器，互不共享状态')
check('先解析截断流再解析完好流，结果不受前一次缓冲影响', () => {
  const bad = parseLengthPrefixed(overDeclaredBytes, 7)
  const good = parseLengthPrefixed(crossAlignBytes, 5)
  assert.equal(bad.records.length, 1)
  assert.equal(bad.errorOffset, 36)
  assert.equal(good.records.length, 1)
  assert.equal(good.error, null)
  // A fresh parse of the bad stream again yields the same offset.
  const badAgain = parseLengthPrefixed(overDeclaredBytes, 7)
  assert.equal(badAgain.errorOffset, 36)
})
check('hexToBytes 接受空白与 0x 前缀，非法字符给出位置', () => {
  assert.deepEqual([...hexToBytes('0x00 00\n00 2e')], [0, 0, 0, 0x2e])
  assert.throws(() => hexToBytes('00zz'), /无效的十六进制字符/)
})

console.log('\n[7] 帧体必须是单个 JSON 值')
check('体含两个相邻 JSON 值（尾随数据）时拒绝并定位到帧体起点', () => {
  const body = new TextEncoder().encode('{"a":1}{"b":2}')
  const prefix = new Uint8Array(4)
  new DataView(prefix.buffer).setUint32(0, body.length, false)
  const stream = new Uint8Array(prefix.length + body.length)
  stream.set(prefix, 0)
  stream.set(body, 4)
  const result = parseLengthPrefixed(stream, 3)
  assert.equal(result.records.length, 0)
  assert.equal(result.errorDetail?.kind, 'bad-json')
  assert.equal(result.errorOffset, 4, '错误偏移为帧体起始字节 4')
})
check('帧体为单个 JSON 标量（如 42）可正常解析', () => {
  const result = parseLengthPrefixed(encodeLengthPrefixed([42]), 2)
  assert.equal(result.error, null)
  assert.equal(result.records.length, 1)
  assert.equal((result.records[0] as unknown as number), 42)
})

console.log(`\n${failures === 0 ? 'ALL VERIFICATIONS PASSED' : `${failures} CHECK(S) FAILED`}\n`)
process.exit(failures === 0 ? 0 : 1)
