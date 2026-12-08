"use client";
// Minimal SVG sparkline for display-only series (numbers are already converted for drawing).
export function Sparkline({ values, width = 240, height = 48, label, stroke }: { values: readonly number[]; width?: number; height?: number; label: string; stroke?: string }) {
  if (values.length < 2) return <span className="muted" style={{ fontSize: 12 }}>collecting…</span>;
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const span = hi - lo || 1;
  const d = values
    .map((v, i) => `${i === 0 ? "M" : "L"}${((i / (values.length - 1)) * width).toFixed(1)},${(height - 4 - ((v - lo) / span) * (height - 8)).toFixed(1)}`)
    .join(" ");
  const up = values[values.length - 1]! >= values[0]!;
  return (
    <svg viewBox={`0 0 ${width} ${height}`} width="100%" height={height} role="img" aria-label={label} preserveAspectRatio="none">
      <path d={d} fill="none" stroke={stroke ?? (up ? "var(--pos)" : "var(--neg)")} strokeWidth={2} vectorEffect="non-scaling-stroke" />
    </svg>
  );
}
