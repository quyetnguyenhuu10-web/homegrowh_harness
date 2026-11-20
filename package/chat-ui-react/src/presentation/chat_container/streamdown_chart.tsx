import { useLayoutEffect, useMemo, useRef, useState } from "react"
import type { CustomRendererProps } from "streamdown"
import { inlineTypographyNames, readInlineOptionalFontSize, readInlinePixelSize,
  readInlineTypography } from "../inline_typography.shared_leaf.js"
import {
  Area, AreaChart, Bar, BarChart, CartesianGrid, Cell, Legend, Line, LineChart,
  Pie, PieChart, ResponsiveContainer, Tooltip, XAxis, YAxis,
} from "recharts"

/** A deliberately bounded JSON chart grammar. LLM text is data, never executable JS. */
type ChartKind = "bar" | "line" | "area" | "pie"
type ChartDatum = Record<string, string | number>
type ChartSpec = {
  type: ChartKind
  title: string
  xKey: string
  data: ChartDatum[]
  series: { dataKey: string; name: string }[]
}
const palette = ["#b1b1f0", "#c3c3c3", "#8585b6", "#929292", "#dedede", "#676781"]
const ink = "#bdbdbd"
const grid = "#363636"

const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value)
const safeKey = (key: string) => /^[\w\p{L} .-]{1,60}$/u.test(key)
  && !["__proto__", "constructor", "prototype"].includes(key)

export function parseChartSpec(code: string): ChartSpec | null {
  if (code.length > 75_000) return null
  let raw: unknown
  try { raw = JSON.parse(code) } catch { return null }
  if (!record(raw) || !["bar", "line", "area", "pie"].includes(String(raw.type))
    || !Array.isArray(raw.data) || raw.data.length === 0 || raw.data.length > 200)
    return null
  const type = raw.type as ChartKind
  const xKey = typeof raw.xKey === "string" ? raw.xKey : "name"
  if (!safeKey(xKey)) return null
  const entries = Array.isArray(raw.series)
    ? raw.series
    : typeof raw.yKey === "string" ? [{ dataKey: raw.yKey }] : []
  if (entries.length < 1 || entries.length > 6) return null
  const series: ChartSpec["series"] = []
  for (const entry of entries) {
    const item = typeof entry === "string" ? { dataKey: entry } : entry
    if (!record(item) || typeof item.dataKey !== "string"
      || !safeKey(item.dataKey)) return null
    series.push({
      dataKey: item.dataKey,
      name: typeof item.name === "string" ? item.name.slice(0, 60) : item.dataKey,
    })
  }
  const data: ChartDatum[] = []
  for (const point of raw.data) {
    if (!record(point)) return null
    const label = point[xKey]
    if (typeof label !== "string" && typeof label !== "number") return null
    const row: ChartDatum = { [xKey]: String(label).slice(0, 80) }
    for (const item of series) {
      const value = point[item.dataKey]
      if (typeof value !== "number" || !Number.isFinite(value)) return null
      row[item.dataKey] = value
    }
    data.push(row)
  }
  return { type, data, series, xKey,
    title: typeof raw.title === "string" ? raw.title.slice(0, 100) : "Biểu đồ" }
}

const tooltipStyle = { backgroundColor: "#252525", border: "1px solid #474747",
  color: "#ededed", borderRadius: 8, boxShadow: "0 8px 28px rgba(0,0,0,.25)" }

const defaultChartText = {
  xAxisText: ink, yAxisText: ink,
  cartesianLegendText: ink, pieLegendText: ink,
  cartesianTooltipText: "#ededed", pieTooltipText: "#ededed",
  xAxisFontSize: 12, yAxisFontSize: 12,
  cartesianLegendFontSize: 12, pieLegendFontSize: 12,
  cartesianTooltipFontSize: undefined as string | undefined,
  pieTooltipFontSize: undefined as string | undefined,
}
type ChartText = typeof defaultChartText

function Plot({ spec, typography }: { spec: ChartSpec; typography: ChartText }) {
  const axes = <>
    <CartesianGrid stroke={grid} strokeDasharray="3 4" vertical={false}/>
    <XAxis dataKey={spec.xKey} stroke={ink}
      tick={{ fill: typography.xAxisText, fontSize: typography.xAxisFontSize }}
      tickLine={false} axisLine={false}/>
    <YAxis stroke={ink}
      tick={{ fill: typography.yAxisText, fontSize: typography.yAxisFontSize }}
      tickLine={false} axisLine={false} width={48}/>
    <Tooltip contentStyle={{ ...tooltipStyle, color: typography.cartesianTooltipText,
      ...(typography.cartesianTooltipFontSize ? { fontSize: typography.cartesianTooltipFontSize } : {}) }}
      cursor={{ fill: "#ffffff0b" }}/>
    <Legend wrapperStyle={{ color: typography.cartesianLegendText,
      fontSize: typography.cartesianLegendFontSize }}/>
  </>
  if (spec.type === "bar") return <ResponsiveContainer width="100%" height={270}><BarChart data={spec.data} margin={{ top: 12, right: 14, bottom: 6, left: 0 }}>
    {axes}
    {spec.series.map((s, i) => <Bar key={s.dataKey} dataKey={s.dataKey}
      name={s.name} fill={palette[i % palette.length]} radius={[3, 3, 0, 0]}/>)}
  </BarChart></ResponsiveContainer>
  if (spec.type === "line") return <ResponsiveContainer width="100%" height={270}><LineChart data={spec.data}
    margin={{ top: 12, right: 14, bottom: 6, left: 0 }}>
    {axes}
    {spec.series.map((s, i) => <Line key={s.dataKey} type="monotone" dataKey={s.dataKey}
      name={s.name} stroke={palette[i % palette.length]} strokeWidth={2} dot={false}/>)}
  </LineChart></ResponsiveContainer>
  if (spec.type === "area") return <ResponsiveContainer width="100%" height={270}><AreaChart data={spec.data}
    margin={{ top: 12, right: 14, bottom: 6, left: 0 }}>
    {axes}
    {spec.series.map((s, i) => <Area key={s.dataKey} type="monotone"
      dataKey={s.dataKey} name={s.name} stroke={palette[i % palette.length]}
      fill={palette[i % palette.length]} fillOpacity={0.14}/>)}
  </AreaChart></ResponsiveContainer>
  const metric = spec.series[0]!
  return <ResponsiveContainer width="100%" height={270}><PieChart>
    <Pie data={spec.data} dataKey={metric.dataKey} nameKey={spec.xKey}
      cx="50%" cy="48%" outerRadius="75%" stroke="#181818" strokeWidth={2}>
      {spec.data.map((_, i) => <Cell key={i} fill={palette[i % palette.length]}/>)}
    </Pie>
    <Tooltip contentStyle={{ ...tooltipStyle, color: typography.pieTooltipText,
      ...(typography.pieTooltipFontSize ? { fontSize: typography.pieTooltipFontSize } : {}) }}/>
    <Legend wrapperStyle={{ color: typography.pieLegendText, fontSize: typography.pieLegendFontSize }}/>
  </PieChart></ResponsiveContainer>
}

/** Fence syntax: ```chart followed by {type,xKey,series,data}. */
export function StreamdownChart({ code, isIncomplete }: CustomRendererProps) {
  const spec = useMemo(() => isIncomplete ? null : parseChartSpec(code), [code, isIncomplete])
  const figure = useRef<HTMLElement>(null)
  const [typography, setTypography] = useState<ChartText>(defaultChartText)
  useLayoutEffect(() => {
    const element = figure.current
    if (!element) return
    const next: ChartText = {
      xAxisText: readInlineTypography(element, inlineTypographyNames.chartXAxisText, ink),
      yAxisText: readInlineTypography(element, inlineTypographyNames.chartYAxisText, ink),
      cartesianLegendText: readInlineTypography(element, inlineTypographyNames.chartCartesianLegendText, ink),
      pieLegendText: readInlineTypography(element, inlineTypographyNames.chartPieLegendText, ink),
      cartesianTooltipText: readInlineTypography(element, inlineTypographyNames.chartCartesianTooltipText, "#ededed"),
      pieTooltipText: readInlineTypography(element, inlineTypographyNames.chartPieTooltipText, "#ededed"),
      xAxisFontSize: readInlinePixelSize(element, inlineTypographyNames.chartXAxisFontSize, 12),
      yAxisFontSize: readInlinePixelSize(element, inlineTypographyNames.chartYAxisFontSize, 12),
      cartesianLegendFontSize: readInlinePixelSize(element, inlineTypographyNames.chartCartesianLegendFontSize, 12),
      pieLegendFontSize: readInlinePixelSize(element, inlineTypographyNames.chartPieLegendFontSize, 12),
      cartesianTooltipFontSize: readInlineOptionalFontSize(element, inlineTypographyNames.chartCartesianTooltipFontSize),
      pieTooltipFontSize: readInlineOptionalFontSize(element, inlineTypographyNames.chartPieTooltipFontSize),
    }
    setTypography(current => Object.keys(next).every(key =>
      current[key as keyof ChartText] === next[key as keyof ChartText]) ? current : next)
  }, [spec])
  if (isIncomplete) return <div className="my-4 rounded-lg border border-border bg-card p-3 text-muted-foreground" data-chart-state="pending"
    role="status">Đang nhận dữ liệu biểu đồ…</div>
  if (!spec) return <div className="my-4 rounded-lg border border-border bg-card p-3 text-foreground" data-chart-state="invalid">
    <div className="mb-2 font-semibold text-sm">Không đọc được dữ liệu biểu đồ</div>
    <pre className="max-h-72 overflow-auto"><code>{code}</code></pre>
  </div>
  return <figure ref={figure} className="my-4 w-full min-w-0 rounded-lg border border-border bg-card p-3 text-foreground" data-chart-state="ready"
    aria-label={spec.title}>
    <figcaption className="mb-2 font-semibold text-sm">{spec.title}</figcaption>
    <div className="h-[270px] w-full min-w-0">
      <Plot spec={spec} typography={typography}/>
    </div>
  </figure>
}
