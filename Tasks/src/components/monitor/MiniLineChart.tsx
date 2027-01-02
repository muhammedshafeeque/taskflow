/** A small line chart for Monitor series: one or more lines on a shared time axis, values 0 to `max`. */
export type ChartLine = { label: string; color: string; values: Array<number | null> };

export default function MiniLineChart({
  lines,
  labels,
  max = 100,
  height = 120,
  unit = '%',
  markers = [],
}: {
  lines: ChartLine[];
  labels: string[];
  max?: number;
  height?: number;
  unit?: string;
  /** Vertical marks, such as deploys: index into the points and a short label. */
  markers?: Array<{ index: number; label: string }>;
}) {
  const n = labels.length;
  const width = 600;
  if (n === 0) return <p className="text-[12px] text-[color:var(--text-muted)]">No data in this range yet.</p>;
  const top = Math.max(max, ...lines.flatMap((l) => l.values.filter((v): v is number => v !== null)));
  const x = (i: number) => (n === 1 ? width / 2 : (i / (n - 1)) * width);
  const y = (v: number) => height - (v / (top || 1)) * height;
  const path = (values: Array<number | null>) => {
    let d = '';
    let pen = false;
    values.forEach((v, i) => {
      if (v === null) {
        pen = false;
        return;
      }
      d += `${pen ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)} `;
      pen = true;
    });
    return d;
  };
  return (
    <div>
      <svg viewBox={`0 0 ${width} ${height}`} className="h-32 w-full" preserveAspectRatio="none" role="img" aria-label={lines.map((l) => l.label).join(', ')}>
        <line x1="0" x2={width} y1={y(top)} y2={y(top)} stroke="var(--border-subtle)" strokeDasharray="4 4" />
        <line x1="0" x2={width} y1={height} y2={height} stroke="var(--border-subtle)" />
        {markers.map((m) => (
          <line key={`${m.index}-${m.label}`} x1={x(m.index)} x2={x(m.index)} y1="0" y2={height} stroke="#a78bfa" strokeDasharray="3 3">
            <title>{m.label}</title>
          </line>
        ))}
        {lines.map((l) => (
          <path key={l.label} d={path(l.values)} fill="none" stroke={l.color} strokeWidth="2" vectorEffect="non-scaling-stroke" />
        ))}
      </svg>
      <div className="mt-1 flex flex-wrap justify-between gap-2 text-[11px] text-[color:var(--text-muted)]">
        <span>{labels[0]}</span>
        <span className="flex gap-3">
          {lines.map((l) => {
            const last = [...l.values].reverse().find((v) => v !== null);
            return (
              <span key={l.label} className="flex items-center gap-1">
                <span className="inline-block h-2 w-2 rounded-full" style={{ background: l.color }} />
                {l.label}
                {last !== undefined && last !== null ? ` ${last}${unit}` : ''}
              </span>
            );
          })}
        </span>
        <span>{labels[n - 1]}</span>
      </div>
    </div>
  );
}
