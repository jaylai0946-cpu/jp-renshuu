import { useCallback, useEffect, useRef } from 'react'
import type { InkPoint, Point } from '../lib/path'
import { KANJIVG_SIZE } from '../lib/strokes'

export type Verdict = 'ok' | 'shape' | 'bad'

export interface BrushProps {
  /** 畫布邊長（CSS px）。田字格是正方形 */
  size: number
  /**
   * 擋掉觸控。開著時手指和手掌碰到不會留下痕跡。
   * 滑鼠和觸控板照常能寫——它們不會是壓在螢幕上的手掌，擋了只會讓筆電完全寫不了
   */
  penOnly: boolean
  /** 已經寫完的筆畫，座標是畫布的 CSS px。由上層拿著，才好做復原和清除 */
  strokes: InkPoint[][]
  /**
   * 寫完一筆。byPen 是這一筆是不是 Apple Pencil 寫的，上層拿來決定判分鬆緊。
   * continued 是「這段接在上一筆後面」：筆尖在同一個地方離開又馬上碰回來（斷觸），
   * 上層要把它接到上一筆，不是算成新的一筆
   */
  onStroke: (points: InkPoint[], byPen: boolean, continued: boolean) => void
  /** 筆碰到畫布（開始寫一筆）。上層用來暫停「寫滿了就判分」，免得斷觸接回來之前就先判了 */
  onStrokeStart?: () => void
  /** 描寫模式的淡範本，座標在 KanjiVG 的 109×109 */
  ghost?: Point[][]
  /** 每一筆的判分結果，長度對齊 strokes。階段 3 會用到 */
  verdicts?: Verdict[]
  /** 使用者用手指碰但 penOnly 開著時呼叫，上層用來提示。滑鼠不會觸發 */
  onPenOnlyBlocked?: () => void
}

const BASE_WIDTH = 7
/**
 * 斷觸：Apple Pencil 寫到一半壓力太輕、或系統短暫丟掉接觸，會變成「放開 → 馬上又按下」。
 * 在這麼短的時間內、從剛剛離開的地方附近接著寫，就當成同一筆
 */
const STITCH_MS = 120
const STITCH_DIST = 0.05
/** 正在寫的筆這麼久沒有任何事件，當成放開事件掉了（不然整張畫布會卡住寫不了） */
const STALE_MS = 600
const GHOST_WIDTH = 9
const GHOST_ALPHA = 0.22

const COLOR: Record<Verdict | 'ink', string> = {
  ok: '--ok',
  shape: '--amber',
  bad: '--bad',
  ink: '--ink',
}

/**
 * 手寫畫布。
 *
 * iPad 上最容易出事的幾件事都在這裡處理：
 * - touch-action: none（CSS 裡），寫字時頁面不能跟著捲
 * - penOnly 時擋掉 pointerType === 'touch'，手掌壓上去不會畫出一條線（滑鼠照收）
 * - getCoalescedEvents() 把兩次 move 之間被合併掉的點補回來，線條才平順
 * - pressure 改筆畫粗細；滑鼠和手指不回報壓力，給固定值免得變成 0 寬度
 * - devicePixelRatio 縮放，Retina 上才不糊
 * - pointercancel（被系統手勢打斷）要把這一筆收掉，不能卡住；寫到一半的那段留著
 * - 斷觸：筆尖短暫離開又碰回來，接成同一筆（見 STITCH_MS）
 * - 寫字時手掌碰到頁面其他地方，整頁不准捲，Safari 才不會取消正在寫的筆
 *
 * 書寫途中刻意不呼叫 setState：iPad 的筆一秒可以送上百個點，每個點都
 * 觸發一次 React render 會直接掉幀。移動時只把新的那一小段畫上去，
 * 整張重畫留給 props 變動（復原、清除、換字）時。
 */
export function Brush({
  size,
  penOnly,
  strokes,
  onStroke,
  onStrokeStart,
  ghost,
  verdicts,
  onPenOnlyBlocked,
}: BrushProps) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  /** 正在寫的那一筆。放 ref 不放 state，避免每個點都 render */
  const liveRef = useRef<InkPoint[] | null>(null)
  /** 正在寫的是哪一根筆／手指。同時只收一個，第二根不理 */
  const pointerRef = useRef<number | null>(null)
  const byPenRef = useRef(false)
  /** 上一筆在哪裡、什麼時候、用什麼放開的。判斷斷觸用 */
  const lastEndRef = useRef<{ x: number; y: number; t: number; type: string } | null>(null)
  /** 正在寫的這一筆是不是斷觸後接回來的 */
  const continuedRef = useRef(false)
  /** 正在寫的那根筆最後一次有事件的時間 */
  const lastEventRef = useRef(0)
  const typeRef = useRef('')

  const context = useCallback((): CanvasRenderingContext2D | null => {
    const ctx = canvasRef.current?.getContext('2d') ?? null
    if (!ctx) return null
    const dpr = window.devicePixelRatio || 1
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.lineCap = 'round'
    ctx.lineJoin = 'round'
    return ctx
  }, [])

  const cssVar = useCallback((name: string): string => {
    const canvas = canvasRef.current
    if (!canvas) return '#000'
    return getComputedStyle(canvas).getPropertyValue(name).trim() || '#000'
  }, [])

  /** 整張重畫。只在 props 變動時做 */
  const redraw = useCallback(() => {
    const ctx = context()
    if (!ctx) return
    ctx.clearRect(0, 0, size, size)

    // 田字格的十字輔助線。外框由 CSS 的 border 負責
    ctx.save()
    ctx.strokeStyle = cssVar('--grid')
    ctx.lineWidth = 1.5
    ctx.setLineDash([6, 5])
    ctx.beginPath()
    ctx.moveTo(0, size / 2)
    ctx.lineTo(size, size / 2)
    ctx.moveTo(size / 2, 0)
    ctx.lineTo(size / 2, size)
    ctx.stroke()
    ctx.restore()

    if (ghost?.length) {
      ctx.save()
      ctx.globalAlpha = GHOST_ALPHA
      ctx.strokeStyle = cssVar(COLOR.ink)
      ctx.lineWidth = GHOST_WIDTH
      const k = size / KANJIVG_SIZE
      for (const stroke of ghost) {
        if (stroke.length < 2) continue
        ctx.beginPath()
        ctx.moveTo(stroke[0].x * k, stroke[0].y * k)
        for (const p of stroke.slice(1)) ctx.lineTo(p.x * k, p.y * k)
        ctx.stroke()
      }
      ctx.restore()
    }

    strokes.forEach((stroke, i) => {
      const color = cssVar(COLOR[verdicts?.[i] ?? 'ink'])
      if (stroke.length === 1) {
        dot(ctx, stroke[0], color)
        return
      }
      for (let k = 1; k < stroke.length; k++) segment(ctx, stroke[k - 1], stroke[k], color)
    })

    const live = liveRef.current
    if (live) {
      const color = cssVar(COLOR.ink)
      if (live.length === 1) dot(ctx, live[0], color)
      for (let k = 1; k < live.length; k++) segment(ctx, live[k - 1], live[k], color)
    }
  }, [context, cssVar, ghost, size, strokes, verdicts])

  // 尺寸或 DPR 變了要重新配置 backing store，不然 Retina 上會糊
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const dpr = window.devicePixelRatio || 1
    canvas.width = Math.round(size * dpr)
    canvas.height = Math.round(size * dpr)
    canvas.style.width = `${size}px`
    canvas.style.height = `${size}px`
    redraw()
  }, [redraw, size])

  useEffect(redraw, [redraw])

  /*
   * 寫字時手掌壓到畫布外面，Safari 會把它當成捲動頁面，順手把正在寫的筆取消掉（斷觸）。
   * 有一筆正在寫的時候，整頁的觸控都不讓它捲。
   */
  useEffect(() => {
    function block(e: TouchEvent) {
      if (pointerRef.current !== null && e.cancelable) e.preventDefault()
    }
    document.addEventListener('touchstart', block, { passive: false })
    document.addEventListener('touchmove', block, { passive: false })
    return () => {
      document.removeEventListener('touchstart', block)
      document.removeEventListener('touchmove', block)
    }
  }, [])

  function toPoint(e: { clientX: number; clientY: number; pointerType?: string; pressure?: number }, rect: DOMRect): InkPoint {
    const pressure = e.pointerType === 'pen' && (e.pressure ?? 0) > 0 ? e.pressure! : 0.5
    return { x: e.clientX - rect.left, y: e.clientY - rect.top, pressure }
  }

  function handleDown(e: React.PointerEvent<HTMLCanvasElement>) {
    if (penOnly && e.pointerType === 'touch') {
      // 手掌碰到不要打斷正在寫的筆
      if (pointerRef.current === null) onPenOnlyBlocked?.()
      return
    }
    if (pointerRef.current !== null) {
      // 上一根筆的放開事件可能掉了：太久沒動靜就先把它收掉，不然再也寫不了
      if (e.timeStamp - lastEventRef.current < STALE_MS) return
      endStroke(true)
    }
    e.preventDefault()
    byPenRef.current = e.pointerType === 'pen'
    typeRef.current = e.pointerType

    const canvas = canvasRef.current
    if (!canvas) return
    canvas.setPointerCapture?.(e.pointerId)
    pointerRef.current = e.pointerId
    lastEventRef.current = e.timeStamp

    const point = toPoint(e, canvas.getBoundingClientRect())
    const last = lastEndRef.current
    continuedRef.current =
      last !== null &&
      last.type === e.pointerType &&
      e.timeStamp - last.t < STITCH_MS &&
      Math.hypot(point.x - last.x, point.y - last.y) < size * STITCH_DIST
    liveRef.current = [point]
    onStrokeStart?.()

    const ctx = context()
    if (ctx) dot(ctx, point, cssVar(COLOR.ink))
  }

  function handleMove(e: React.PointerEvent<HTMLCanvasElement>) {
    const live = liveRef.current
    if (e.pointerId !== pointerRef.current || !live) return
    e.preventDefault()
    lastEventRef.current = e.timeStamp

    const canvas = canvasRef.current
    const ctx = context()
    if (!canvas || !ctx) return
    const rect = canvas.getBoundingClientRect()
    const color = cssVar(COLOR.ink)

    // 兩次 move 之間瀏覽器可能合併掉好幾個取樣點，補回來線條才不會有折角
    const native = e.nativeEvent
    const coalesced =
      typeof native.getCoalescedEvents === 'function' ? native.getCoalescedEvents() : []
    for (const raw of coalesced.length ? coalesced : [native]) {
      const point = toPoint(raw, rect)
      segment(ctx, live[live.length - 1], point, color)
      live.push(point)
    }
  }

  function finish(e: React.PointerEvent<HTMLCanvasElement>) {
    if (e.pointerId !== pointerRef.current) return
    endStroke(true, e.timeStamp)
  }

  /** 收掉正在寫的這一筆，交給上層。keep=false 就丟掉 */
  function endStroke(keep: boolean, at = performance.now()) {
    const id = pointerRef.current
    const points = liveRef.current
    liveRef.current = null
    pointerRef.current = null

    const canvas = canvasRef.current
    if (id !== null && canvas?.hasPointerCapture?.(id)) canvas.releasePointerCapture(id)

    const end = points?.[points.length - 1]
    lastEndRef.current = end ? { x: end.x, y: end.y, t: at, type: typeRef.current } : null

    // 交給上層收進 strokes，props 一變 redraw 就會把它畫成正式的筆畫
    if (keep && points?.length) onStroke(points, byPenRef.current, continuedRef.current)
    else redraw()
    continuedRef.current = false
  }

  return (
    <canvas
      ref={canvasRef}
      className="pad"
      // CSS 尺寸直接寫在元素上：上層（手寫頁的 useFitPad）在 layout effect 量版面，
      // 等不到這裡的 useEffect，沒寫的話量到的是 canvas 預設的 300×150
      style={{ width: size, height: size }}
      onPointerDown={handleDown}
      onPointerMove={handleMove}
      onPointerUp={finish}
      // 被系統打斷（手掌、邊緣手勢）時，已經寫的那段留著；筆馬上碰回來的話會接成同一筆
      onPointerCancel={finish}
      onLostPointerCapture={(e) => {
        if (e.pointerId === pointerRef.current) finish(e)
      }}
      onContextMenu={(e) => e.preventDefault()}
      aria-label="手寫區"
    />
  )
}

/** 每一小段用自己的壓力決定粗細，筆鋒才有輕重 */
function segment(ctx: CanvasRenderingContext2D, a: InkPoint, b: InkPoint, color: string) {
  ctx.strokeStyle = color
  ctx.lineWidth = BASE_WIDTH * (0.55 + b.pressure * 0.9)
  ctx.beginPath()
  ctx.moveTo(a.x, a.y)
  ctx.lineTo(b.x, b.y)
  ctx.stroke()
}

/** 點一下就放開也要留個點，不然使用者以為沒寫到 */
function dot(ctx: CanvasRenderingContext2D, p: InkPoint, color: string) {
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.arc(p.x, p.y, (BASE_WIDTH * (0.55 + p.pressure * 0.9)) / 2, 0, Math.PI * 2)
  ctx.fill()
}
