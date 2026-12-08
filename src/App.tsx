import { useMemo, useState } from 'react'
import {
  ArrowRightLeft,
  Binary,
  Braces,
  Bug,
  Check,
  ChevronRight,
  CircleAlert,
  Eraser,
  FileCode2,
  FlaskConical,
  ListTree,
  Play,
  RotateCcw,
  Scissors,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import {
  compareEncodings,
  defaultLpHex,
  encodeLengthPrefixed,
  hexToBytes,
  parseJsonLinesLoose,
  parseWorkbench,
  prettyHex,
  runSelfCheck,
  sampleInput,
  sampleRecords,
  truncatedJsonlSample,
  workbenchFixtures,
  type CheckOutcome,
  type FrameMode,
  type LPFrameSnapshot,
  type TraceRow,
} from './domain'

const tabs = [
  { id: 'chunks', label: '输入切片', icon: Scissors },
  { id: 'trace', label: '帧状态轨迹', icon: ListTree },
  { id: 'compare', label: '双模式对比', icon: ArrowRightLeft },
  { id: 'recovery', label: '样例核对', icon: Bug },
  { id: 'grammar', label: '协议语法', icon: Braces },
]

const SWEEP_SIZES = [1, 2, 3, 5, 8, 13, 16]
const SLIDER_MAX = 32

function scrollToPanel(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })
}

/* ---------------- trace sub-components ---------------- */

function SnapshotChip({ label, snapshot }: { label: string; snapshot: LPFrameSnapshot }) {
  let detail = '—'
  if (snapshot.phase === 'PREFIX') {
    detail = `前缀 ${snapshot.prefixHave}/4 @${snapshot.prefixStart}`
  } else if (snapshot.phase === 'BODY') {
    detail = `体 ${snapshot.bodyReceived}/${snapshot.declaredLength ?? '?'} @${snapshot.bodyStart}`
    if (snapshot.missing) detail += ` · 缺 ${snapshot.missing}B`
  } else if (snapshot.phase === 'IDLE') {
    detail = `下一帧 @${snapshot.prefixStart}`
  } else {
    detail = '装配中止'
  }
  return (
    <span className={`snap-chip snap-${snapshot.phase.toLowerCase()}`}>
      <em>{label}</em>
      <b>{snapshot.phase}</b>
      <code>{detail}</code>
    </span>
  )
}

function TraceCard({ row }: { row: TraceRow }) {
  const isError = row.state.includes('ERROR') || row.event === 'hex-error' || row.state.includes('TRUNCATED')
  return (
    <div className={`trace-card${isError ? ' is-error' : ''}${row.crossChunk ? ' is-cross' : ''}`}>
      <div className="tc-head">
        <span className="tc-idx">#{String(row.index).padStart(2, '0')}</span>
        <span className="tc-off" title="绝对字节偏移（十进制）">
          @{row.offset.toString(16).padStart(4, '0')} · {row.offset}B
        </span>
        <span className="tc-chunk">chunk {row.bytes}B</span>
        {row.crossChunk && <span className="tc-badge cross-badge">跨块</span>}
        {row.event === 'flush' && <span className="tc-badge flush-badge">FLUSH</span>}
        <span className={`tc-state ${isError ? 'state-warn' : 'state-ok'}`}>{row.state}</span>
        <span className="tc-out" title={row.output}>
          {row.output}
        </span>
      </div>
      {row.hex && (
        <div className="tc-hex">
          <span className="hex-tag">SRC BYTES</span>
          <code>{row.hex}</code>
        </div>
      )}
      {row.lpFrame && (
        <div className="tc-range">
          <span className="range-chip">
            帧#{row.lpFrame.index} 前缀 [{row.lpFrame.prefixStart},{row.lpFrame.prefixEnd})
          </span>
          <span className="range-chip">
            帧体 [{row.lpFrame.bodyStart},{row.lpFrame.bodyEnd ?? '…'})
            {row.lpFrame.declaredLength !== null ? ` · 声明 ${row.lpFrame.declaredLength}B` : ''}
          </span>
          <span className="range-chip">
            已收 {row.lpFrame.received}
            {row.lpFrame.declaredLength !== null ? `/${row.lpFrame.declaredLength}` : ''}B
          </span>
        </div>
      )}
      {row.jsonlLine && (
        <div className="tc-range">
          <span className="range-chip">
            JSONL 行#{row.jsonlLine.index} 范围 [{row.jsonlLine.lineStart},{row.jsonlLine.lineEnd}) ·{' '}
            {row.jsonlLine.byteLength}B{row.jsonlLine.complete ? ' · 完整' : ' · 累积中'}
          </span>
        </div>
      )}
      {row.lpBefore && row.lpAfter && (
        <div className="tc-flow">
          <SnapshotChip label="块前" snapshot={row.lpBefore} />
          <ChevronRight size={12} className="flow-arrow" />
          <SnapshotChip label="块后" snapshot={row.lpAfter} />
        </div>
      )}
    </div>
  )
}

function CheckCard({ outcome }: { outcome: CheckOutcome }) {
  return (
    <div className={`check-card${outcome.passed ? ' pass' : ' fail'}`}>
      <div className="check-head">
        {outcome.passed ? <Check size={15} className="check-icon good" /> : <CircleAlert size={15} className="check-icon bad" />}
        <b>{outcome.title}</b>
        <span className="check-id">{outcome.caseId}</span>
        <span className={`check-verdict ${outcome.passed ? 'good' : 'bad'}`}>{outcome.passed ? 'PASS' : 'FAIL'}</span>
      </div>
      <p className="check-scenario">{outcome.scenario}</p>
      <div className="check-numbers">
        <span>
          期望：<b>{outcome.expectedRecords} records</b> · 错误偏移{' '}
          <b>{outcome.expectedErrorOffset ?? '—'}</b>
        </span>
        <span>
          实测（{outcome.canonicalChunkSize}B 块）：<b className={outcome.passed ? 'good' : 'bad'}>
            {outcome.canonical.records} records
          </b>{' '}
          · 错误偏移 <b className={outcome.passed ? 'good' : 'bad'}>{outcome.canonical.errorOffset ?? '—'}</b>
        </span>
      </div>
      <div className="run-chips">
        {outcome.runs.map((run) => (
          <span key={run.chunkSize} className={`run-chip ${run.errorOffset === outcome.expectedErrorOffset && run.records === outcome.expectedRecords ? 'ok' : 'bad'}`}>
            {run.chunkSize}B → {run.records}r / off {run.errorOffset ?? 'ok'}
          </span>
        ))}
      </div>
      <div className="check-evidence">{outcome.evidence}</div>
    </div>
  )
}

/* ---------------- main app ---------------- */

export function App() {
  const [active, setActive] = useState('chunks')
  const [mode, setMode] = useState<FrameMode>('jsonl')
  const [jsonlText, setJsonlText] = useState(sampleInput)
  const [lpHex, setLpHex] = useState(defaultLpHex)
  const [chunkSize, setChunkSize] = useState(5)
  const [session, setSession] = useState(1)
  const [genNotice, setGenNotice] = useState<{ ok: boolean; text: string } | null>(null)

  const checks = useMemo(() => runSelfCheck(), [])
  const allChecksPass = checks.every((check) => check.passed)

  const jsonlBytes = useMemo(() => new TextEncoder().encode(jsonlText), [jsonlText])
  const lpHexInfo = useMemo(() => {
    try {
      return { bytes: hexToBytes(lpHex), error: null as string | null }
    } catch (caught) {
      return { bytes: null as Uint8Array | null, error: caught instanceof Error ? caught.message : String(caught) }
    }
  }, [lpHex])

  const activeText = mode === 'jsonl' ? jsonlText : lpHex
  const result = useMemo(() => parseWorkbench(mode, activeText, chunkSize), [mode, activeText, chunkSize])
  const activeByteLength = mode === 'jsonl' ? jsonlBytes.length : lpHexInfo.bytes?.length ?? 0

  const comparison = useMemo(() => compareEncodings(sampleRecords, chunkSize), [chunkSize])
  const sweep = useMemo(
    () => SWEEP_SIZES.map((size) => ({ size, result: parseWorkbench(mode, activeText, size) })),
    [mode, activeText],
  )

  function switchMode(next: FrameMode) {
    if (next === mode) return
    // Explicit isolation: each mode keeps its own editor text, and every parse
    // builds a brand-new assembler/carry buffer inside parseWorkbench. The old
    // mode's buffer is never shared or reused.
    setMode(next)
    setSession((value) => value + 1)
    setGenNotice(null)
    setActive('chunks')
  }

  function loadJsonlSample(kind: 'default' | 'truncated') {
    setMode('jsonl')
    setJsonlText(kind === 'default' ? sampleInput : truncatedJsonlSample)
    setChunkSize(5)
    setSession((value) => value + 1)
    setGenNotice(null)
  }

  function loadFixture(fixture: (typeof workbenchFixtures)[number]) {
    setMode('lp4be')
    setLpHex(prettyHex(fixture.bytes))
    setChunkSize(fixture.chunkSize)
    setSession((value) => value + 1)
    setGenNotice(null)
    setActive('chunks')
    scrollToPanel('chunks')
  }

  function generateLpFromJsonl() {
    const parsed = parseJsonLinesLoose(jsonlText)
    if (parsed.error) {
      setGenNotice({ ok: false, text: `JSONL 转 LP 失败：${parsed.error}` })
      return
    }
    if (parsed.records.length === 0) {
      setGenNotice({ ok: false, text: '当前 JSONL 没有任何非空记录，无法生成帧流。' })
      return
    }
    setLpHex(prettyHex(encodeLengthPrefixed(parsed.records)))
    setMode('lp4be')
    setSession((value) => value + 1)
    setGenNotice({ ok: true, text: `已把 ${parsed.records.length} 条 JSONL 记录编码为 4B-BE 长度前缀帧（独立 LP 缓冲）。` })
  }

  function clearActiveBuffer() {
    if (mode === 'jsonl') setJsonlText('')
    else setLpHex('')
    setSession((value) => value + 1)
    setGenNotice(null)
  }

  function resetCurrentSample() {
    if (mode === 'jsonl') setJsonlText(sampleInput)
    else setLpHex(defaultLpHex)
    setChunkSize(5)
    setSession((value) => value + 1)
    setGenNotice(null)
  }

  const rulerBytes = mode === 'jsonl' ? jsonlBytes : lpHexInfo.bytes
  const errorOffsetLabel =
    result.errorDetail?.kind === 'hex'
      ? `十六进制字符位置 ${result.errorOffset ?? '—'}`
      : result.errorOffset !== null
        ? `错误偏移 byte ${result.errorOffset}`
        : null

  return (
    <main className="console-shell">
      <header className="console-top">
        <div className="console-brand">
          <span className="brand-glyph">
            <Terminal size={18} />
          </span>
          <div>
            <b>Chunk Protocol Workbench</b>
            <small>STREAM FRAMING / JSONL · LP4BE / SESSION {String(session).padStart(4, '0')}</small>
          </div>
        </div>
        <div className="top-right">
          <span className="build-state">
            <i />
            local fixture
          </span>
          <span className="top-sep" />
          <span className="wire-tag">UTF-8</span>
          <span className="wire-tag">JSON Lines</span>
          <span className="wire-tag wire-tag-lp">LP4BE</span>
          <button className="icon-btn" aria-label="重置当前模式样例" title="重置当前模式样例" onClick={resetCurrentSample}>
            <RotateCcw size={15} />
          </button>
        </div>
      </header>

      <div className="console-layout">
        <aside className="console-sidebar">
          <div className="side-label">PARSER PIPELINE</div>
          <nav>
            {tabs.map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                onClick={() => {
                  setActive(id)
                  scrollToPanel(id)
                }}
                className={active === id ? 'side-item active' : 'side-item'}
              >
                <Icon size={16} />
                <span>{label}</span>
                {id === 'recovery' && allChecksPass && <ShieldCheck size={14} className="side-ok" />}
                {id === 'compare' && comparison.match && <Check size={14} className="side-ok" />}
              </button>
            ))}
          </nav>
          <div className="side-info">
            <span>PROTOCOL A</span>
            <b>JSON Lines / NDJSON</b>
            <small>one UTF-8 JSON value per LF line</small>
            <div className="side-divider" />
            <span>PROTOCOL B</span>
            <b>LP4BE / uint32-BE</b>
            <small>4-byte big-endian length; body = one JSON value; length counts UTF-8 bytes, prefix excluded</small>
            <div className="side-divider" />
            <span>BOUNDS</span>
            <b>chunk size 1–{SLIDER_MAX} bytes</b>
            <small>trace retains source hex, frame ranges and before/after frame state</small>
            <div className="side-divider" />
            <span>BUFFER ISOLATION</span>
            <b>session #{session}</b>
            <small>switching modes keeps separate editors and builds a fresh assembler</small>
          </div>
        </aside>

        <section className="console-main">
          <div className="console-title">
            <div>
              <div className="kicker">WORKSPACE / {active.toUpperCase()}</div>
              <h1>长度前缀帧解析工作台</h1>
              <p>4 字节无符号大端长度前缀（不计入帧体）＋ 单个 JSON 帧体；字节计数让汉字跨块也不会提前结束。</p>
            </div>
            <button className="run-button" onClick={() => scrollToPanel('trace')}>
              <Play size={14} fill="currentColor" />
              查看轨迹
            </button>
          </div>

          <div className="mode-switch" role="tablist" aria-label="帧模式切换">
            <button
              role="tab"
              aria-selected={mode === 'jsonl'}
              className={mode === 'jsonl' ? 'mode-btn active' : 'mode-btn'}
              onClick={() => switchMode('jsonl')}
            >
              <Braces size={17} />
              <span>
                <b>JSON Lines</b>
                <small>UTF-8 JSON 值 + LF 分隔</small>
              </span>
            </button>
            <button
              role="tab"
              aria-selected={mode === 'lp4be'}
              className={mode === 'lp4be' ? 'mode-btn active lp' : 'mode-btn lp'}
              onClick={() => switchMode('lp4be')}
            >
              <Binary size={17} />
              <span>
                <b>长度前缀帧 LP4BE</b>
                <small>4B 大端长度 · 帧体恰好一个 JSON</small>
              </span>
            </button>
            <div className="mode-isolation">
              <ShieldCheck size={14} />
              <span>
                模式切换已隔离旧缓冲：两种模式各持独立编辑内容，每次解析新建装配器（session #{session}）
              </span>
            </div>
          </div>

          <div className="editor-grid">
            <section id="chunks" className="console-panel input-panel">
              <div className="panel-bar">
                <span>
                  <FileCode2 size={15} />
                  {mode === 'jsonl' ? '输入字节流 · JSONL 文本' : '输入字节流 · LP 十六进制'}
                </span>
                <span>
                  {activeByteLength} bytes{mode === 'lp4be' && lpHexInfo.error ? ' · hex 无效' : ''}
                </span>
              </div>
              {mode === 'jsonl' ? (
                <textarea
                  aria-label="JSON Lines 输入"
                  value={jsonlText}
                  onChange={(event) => setJsonlText(event.target.value)}
                  spellCheck={false}
                  placeholder={'每行一个 JSON 值，以换行分隔…'}
                />
              ) : (
                <textarea
                  className="hex-editor"
                  aria-label="长度前缀帧十六进制输入"
                  value={lpHex}
                  onChange={(event) => setLpHex(event.target.value)}
                  spellCheck={false}
                  placeholder={'粘贴十六进制帧流，例如：\n00 00 00 0b 7b 22 6f 6b 22 3a 74 72 75 65 7d'}
                />
              )}
              <div className="editor-controls">
                <label>
                  每块字节数
                  <input
                    type="range"
                    min={1}
                    max={SLIDER_MAX}
                    value={chunkSize}
                    onChange={(event) => setChunkSize((event.target as HTMLInputElement).valueAsNumber)}
                  />
                  <b>{chunkSize} B</b>
                </label>
                <button className="clear-btn" onClick={clearActiveBuffer}>
                  <Eraser size={12} />
                  清空当前缓冲
                </button>
              </div>
              <div className="fixture-row">
                {mode === 'jsonl' ? (
                  <>
                    <button onClick={() => loadJsonlSample('default')}>内置 JSONL 样例（3 条）</button>
                    <button onClick={() => loadJsonlSample('truncated')}>无尾换行截断样例</button>
                    <button className="primary-mini" onClick={generateLpFromJsonl}>
                      <ArrowRightLeft size={12} />
                      JSONL → LP 生成
                    </button>
                  </>
                ) : (
                  workbenchFixtures.map((fixture) => (
                    <button key={fixture.id} onClick={() => loadFixture(fixture)} title={fixture.hint}>
                      {fixture.label}
                      <em>{fixture.chunkSize}B 块</em>
                    </button>
                  ))
                )}
              </div>
              {genNotice && <div className={`inline-notice ${genNotice.ok ? 'ok' : 'error'}`}>{genNotice.text}</div>}
              {mode === 'lp4be' && lpHexInfo.error && (
                <div className="inline-notice error">十六进制输入无法解码：{lpHexInfo.error}</div>
              )}
              <div className="byte-ruler">
                {rulerBytes
                  ? Array.from({ length: Math.min(32, rulerBytes.length) }, (_, index) => (
                      <span key={index} className={index % chunkSize === 0 ? 'chunk-start' : ''} title={`byte ${index}`}>
                        {index.toString(16).padStart(2, '0')}
                      </span>
                    ))
                  : <span className="ruler-empty">空流（0 byte）</span>}
              </div>
            </section>

            <section className="console-panel output-panel">
              <div className="panel-bar">
                <span>
                  <Braces size={15} />
                  解析结果 · {mode === 'jsonl' ? 'JSON Lines' : 'LP4BE'}
                </span>
                <span className={result.error ? 'parse-badge error' : 'parse-badge'}>{result.error ? 'INCOMPLETE / ERROR' : 'VALID'}</span>
              </div>
              <div className="result-count">
                <strong>{result.records.length.toString().padStart(2, '0')}</strong>
                <span>{mode === 'lp4be' ? 'complete frames / records' : 'complete records'}</span>
                <b>{result.error ? <CircleAlert size={15} /> : <Check size={15} />}</b>
              </div>
              <pre>
                {result.records.length ? JSON.stringify(result.records, null, 2) : <span className="placeholder">等待完整记录…</span>}
              </pre>
              {result.error && (
                <div className="parse-error">
                  <CircleAlert size={15} />
                  <div>
                    <span>{result.error}</span>
                    {errorOffsetLabel && <em className="error-offset-chip">{errorOffsetLabel}</em>}
                    {result.errorDetail?.kind === 'short-body' && (
                      <em className="error-offset-chip">
                        EOF @{result.errorDetail.eofOffset} · 缺 {result.errorDetail.missing}B · 帧 #{result.errorDetail.frameIndex}
                      </em>
                    )}
                  </div>
                </div>
              )}
              {!result.error && mode === 'lp4be' && result.frames.length > 0 && (
                <div className="ok-meta">
                  <Check size={13} />
                  {result.frames.length} 帧全部满足「4B 前缀 + 单 JSON 体」，轨迹保留 {result.trace.length} 行
                </div>
              )}
            </section>
          </div>

          <section id="trace" className="console-panel trace-panel">
            <div className="panel-bar">
              <span>
                <ListTree size={15} />
                状态机轨迹
              </span>
              <span>SOURCE HEX · 当前帧范围 · 跨块 BEFORE→AFTER</span>
            </div>
            <div className="trace-summary">
              <span>模式 <b>{mode === 'jsonl' ? 'JSONL' : 'LP4BE'}</b></span>
              <span>切块 <b>{chunkSize}B</b></span>
              <span>送入块数 <b>{result.chunkCount}</b></span>
              <span>轨迹行 <b>{result.trace.length}</b></span>
              <span>完整帧 <b>{result.frames.length}</b></span>
              <span className={result.error ? 'sum-error' : 'sum-ok'}>
                错误偏移 <b>{result.errorOffset ?? '—'}</b>
              </span>
            </div>
            <div className="trace-cards">
              {result.trace.map((row) => (
                <TraceCard key={`${row.event}-${row.offset}-${row.index}`} row={row} />
              ))}
            </div>
            {result.frames.length > 0 && (
              <div className="frame-table-wrap">
                <div className="frame-table-title">帧范围清单（绝对字节偏移，左闭右开；前缀 4B 不计入声明体长）</div>
                <div className="frame-table-scroll">
                  <table className="frame-table">
                    <thead>
                      <tr>
                        <th>帧 #</th>
                        <th>长度前缀范围</th>
                        <th>帧体范围</th>
                        <th>声明长度 (UTF-8 B)</th>
                        <th>帧体 JSON 预览</th>
                      </tr>
                    </thead>
                    <tbody>
                      {result.frames.map((frame) => (
                        <tr key={frame.index}>
                          <td>#{frame.index}</td>
                          <td>
                            [{frame.prefixStart},{frame.prefixEnd})
                          </td>
                          <td>
                            [{frame.bodyStart},{frame.bodyEnd})
                          </td>
                          <td>{frame.declaredLength}</td>
                          <td className="json-preview" title={JSON.stringify(frame.record)}>
                            {JSON.stringify(frame.record)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}
          </section>

          <div className="lower-grid">
            <section id="compare" className="console-panel compare-panel">
              <div className="panel-bar">
                <span>
                  <ArrowRightLeft size={15} />
                  JSON Lines ↔ 长度前缀 同内容对照
                </span>
                <span className={comparison.match ? 'parse-badge' : 'parse-badge error'}>
                  {comparison.match ? 'SEQUENCE MATCH' : 'DIVERGENCE'}
                </span>
              </div>
              <p>
                同一组 {sampleRecords.length} 条逻辑记录分别编码为 JSONL（LF 分隔）与 LP4BE（4B 大端前缀），按当前{' '}
                {chunkSize}B 切块送入各自字节级解析器，再逐项比较记录序列。
              </p>
              <div className="compare-grid">
                <div className="compare-col">
                  <div className="compare-col-head">
                    <Braces size={14} />
                    JSON Lines
                  </div>
                  <dl>
                    <dt>线路字节</dt>
                    <dd>{comparison.jsonl.bytes} B</dd>
                    <dt>切块数</dt>
                    <dd>{comparison.jsonl.chunkCount}</dd>
                    <dt>记录数</dt>
                    <dd className="good">{comparison.jsonl.records}</dd>
                    <dt>状态</dt>
                    <dd className={comparison.jsonl.error ? 'bad' : 'good'}>{comparison.jsonl.error ?? 'VALID'}</dd>
                    <dt>错误偏移</dt>
                    <dd>{comparison.jsonl.errorOffset ?? '—'}</dd>
                  </dl>
                </div>
                <div className="compare-vs">VS</div>
                <div className="compare-col lp">
                  <div className="compare-col-head">
                    <Binary size={14} />
                    LP4BE
                  </div>
                  <dl>
                    <dt>线路字节</dt>
                    <dd>{comparison.lp.bytes} B（含 {sampleRecords.length}×4B 前缀）</dd>
                    <dt>切块数</dt>
                    <dd>{comparison.lp.chunkCount}</dd>
                    <dt>记录数</dt>
                    <dd className="good">{comparison.lp.records}</dd>
                    <dt>状态</dt>
                    <dd className={comparison.lp.error ? 'bad' : 'good'}>{comparison.lp.error ?? 'VALID'}</dd>
                    <dt>错误偏移</dt>
                    <dd>{comparison.lp.errorOffset ?? '—'}</dd>
                  </dl>
                </div>
              </div>
              <div className={`compare-verdict ${comparison.match ? 'good' : 'bad'}`}>
                {comparison.match ? <Check size={15} /> : <CircleAlert size={15} />}
                {comparison.match
                  ? `两种编码在 ${chunkSize}B 切块下得到完全相同的 ${comparison.records.length} 条记录序列；差异仅在线路封装（LP 多 ${comparison.lp.bytes - comparison.jsonl.bytes} 字节前缀）。`
                  : '记录序列不一致，请检查输入。'}
              </div>
              <div className="sweep-title">当前模式（{mode === 'jsonl' ? 'JSONL' : 'LP4BE'}）切分不变性 · 同一编辑内容 × 7 种块大小</div>
              <div className="property-list">
                {sweep.map((property) => (
                  <div key={property.size}>
                    <span>{property.size} B chunks</span>
                    <i style={{ width: `${Math.min(100, property.result.chunkCount * 6)}%` }} />
                    <b className={property.result.error ? 'bad' : 'good'}>
                      {property.result.error
                        ? `ERR @${property.result.errorOffset ?? '?'}`
                        : `${property.result.records.length} records`}
                    </b>
                  </div>
                ))}
              </div>
            </section>

            <section id="recovery" className="console-panel checklist-panel">
              <div className="panel-bar">
                <span>
                  <Bug size={15} />
                  规定样例核对
                </span>
                <span className={allChecksPass ? 'parse-badge' : 'parse-badge error'}>{allChecksPass ? 'ALL CHECKS PASS' : 'CHECK FAILED'}</span>
              </div>
              <p>
                核对任务指定的两类边界样例：帧体长度恰好跨块边界（含汉字跨块），以及声明长度多一字节时的记录数与错误偏移。CLI 复核：
                <code>npm run verify</code>
              </p>
              <div className="check-list">
                {checks.map((outcome) => (
                  <CheckCard key={outcome.caseId} outcome={outcome} />
                ))}
              </div>
            </section>
          </div>

          <section id="grammar" className="console-panel grammar-panel">
            <div className="panel-bar">
              <span>
                <FlaskConical size={15} />
                帧约定与偏移口径
              </span>
              <span>JSONL · LP4BE / v2</span>
            </div>
            <div className="grammar-grid">
              <div className="grammar-col">
                <div className="grammar-col-title">JSON Lines</div>
                <div className="grammar-row">
                  <code>record</code>
                  <span>UTF-8 JSON 值；原始 LF（0x0A）字节作为行分隔</span>
                </div>
                <div className="grammar-row">
                  <code>byte-split</code>
                  <span>按字节累积到 LF；UTF-8 多字节序列不含 0x0A，汉字跨块不会断行</span>
                </div>
                <div className="grammar-row">
                  <code>eof</code>
                  <span>非空尾行没有 LF 分隔符 → TRUNCATED，错误偏移为流末尾</span>
                </div>
              </div>
              <div className="grammar-col">
                <div className="grammar-col-title lp-title">Length-Prefixed（LP4BE）</div>
                <div className="grammar-row">
                  <code>prefix</code>
                  <span>固定 4 字节无符号大端 uint32；前缀本身不计入帧体长度</span>
                </div>
                <div className="grammar-row">
                  <code>length</code>
                  <span>长度按帧体 UTF-8 字节计算（不是字符数）；汉字占 3 字节</span>
                </div>
                <div className="grammar-row">
                  <code>body</code>
                  <span>帧体必须恰好是单个 JSON 值；尾随数据会被 JSON.parse 拒绝</span>
                </div>
                <div className="grammar-row">
                  <code>cross-chunk</code>
                  <span>字节累积到声明长度才解码；汉字被切块切开时等待后续字节，绝不提前结束</span>
                </div>
                <div className="grammar-row">
                  <code>error-offset</code>
                  <span>短前缀/短体的错误偏移 = 不完整单元的期望结束偏移（如多 1 字节样例为 36，EOF 为 35）</span>
                </div>
              </div>
            </div>
            <div className="grammar-note">
              模式切换不清空另一模式的编辑文本，但两种模式的解析缓冲（carry / frameBuffer）互不共享：每次
              useMemo 解析都在 parseWorkbench 内新建装配器。属性结论只对当前样例与列出的切块大小成立；完整断言见
              scripts/verify-framing.ts。
            </div>
          </section>

          <footer className="console-footer">
            <span>{active === 'grammar' ? '协议语法视图' : active === 'recovery' ? '样例核对视图' : '解析器状态已本地计算'}</span>
            <span>
              {allChecksPass ? 'acceptance: pass' : 'acceptance: fail'} · {mode} · {chunkSize}B chunks · {activeByteLength} bytes · session #{session}
            </span>
          </footer>
        </section>
      </div>
    </main>
  )
}
