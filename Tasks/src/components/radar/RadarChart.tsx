import { useState, type KeyboardEvent } from 'react';
import type { Risk } from '../../lib/api';
import { levelOf, LEVELS, RINGS, trendText } from './radarFormat';

const SIZE = 640;
const C = SIZE / 2;
const BAND = 68;
const INNER = 40;
/** Room for the ring's name at the top. */
const GAP = 0.2;
const radiusOf = (ring: number) => INNER + BAND * (ring + 0.5);
/** How many dots fit on a ring without touching. */
const roomOf = (ring: number) => Math.floor((2 * Math.PI * radiusOf(ring) * (1 - GAP)) / 26);

/** Where in its share of the ring a dot sits; different per ring, so single dots do not line up. */
const SHIFT = [0.3, 0.6, 0.25, 0.5];

type Dot = { risk: Risk; x: number; y: number; r: number };

/** Worst first, clockwise from the ring's name, spread over the whole ring. */
function layout(risks: Risk[]): { dots: Dot[]; hidden: number } {
  let hidden = 0;
  const dots = RINGS.flatMap((ring, i) => {
    const all = risks.filter((r) => r.ring === ring.id);
    const shown = all.slice(0, roomOf(i));
    hidden += all.length - shown.length;
    const start = -Math.PI / 2 + GAP * Math.PI;
    const step = (2 * Math.PI * (1 - GAP)) / Math.max(shown.length, 1);
    return shown.map((risk, n) => {
      const angle = start + step * (n + SHIFT[i]);
      return { risk, x: C + radiusOf(i) * Math.cos(angle), y: C + radiusOf(i) * Math.sin(angle), r: 6 + (risk.score / 100) * 6 };
    });
  });
  return { dots, hidden };
}

/** Level by shape as well as colour: circle, diamond, small ring. */
function Mark({ level, x, y, r }: { level: Risk['level']; x: number; y: number; r: number }) {
  const { color } = levelOf(level);
  if (level === 'red') return <circle cx={x} cy={y} r={r} fill={color} stroke="var(--bg-surface)" strokeWidth={2} />;
  if (level === 'amber') return <rect x={x - r * 0.85} y={y - r * 0.85} width={r * 1.7} height={r * 1.7} rx={2} transform={`rotate(45 ${x} ${y})`} fill={color} stroke="var(--bg-surface)" strokeWidth={2} />;
  return <circle cx={x} cy={y} r={Math.max(4, r - 2)} fill="var(--bg-surface)" stroke={color} strokeWidth={2} />;
}

export function RadarChart({ risks, selected, onSelect }: { risks: Risk[]; selected: string | null; onSelect: (risk: Risk) => void }) {
  const [hover, setHover] = useState<string | null>(null);
  const { dots, hidden } = layout(risks);
  const tip = dots.find((d) => d.risk.key === hover);
  const press = (e: KeyboardEvent, risk: Risk) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    onSelect(risk);
  };
  return (
    <div>
      <div className="relative mx-auto max-w-[640px]">
        <svg viewBox={`0 0 ${SIZE} ${SIZE}`} className="block h-auto w-full" role="group" aria-label="Risk radar. The list next to it has the same risks.">
          {[...RINGS].reverse().map((ring, n) => {
            const i = RINGS.length - 1 - n;
            return <circle key={ring.id} cx={C} cy={C} r={INNER + BAND * (i + 1)} fill={i % 2 ? 'var(--bg-surface)' : 'var(--bg-page)'} stroke="var(--border-subtle)" />;
          })}
          <circle cx={C} cy={C} r={INNER} fill="var(--bg-surface)" stroke="var(--border-subtle)" />
          <text x={C} y={C + 6} textAnchor="middle" fontSize={18} fontWeight={700} fill="var(--text-primary)">{risks.filter((r) => r.level === 'red').length}</text>
          <text x={C} y={C + 21} textAnchor="middle" fontSize={11} fill="var(--text-muted)">red</text>
          {RINGS.map((ring, i) => (
            <text key={ring.id} x={C} y={C - radiusOf(i) + 4} textAnchor="middle" fontSize={13} fontWeight={600} fill="var(--text-muted)">{ring.label}</text>
          ))}
          {dots.map(({ risk, x, y, r }) => (
            <g
              key={risk.key}
              role="button"
              tabIndex={0}
              aria-label={`${risk.title}, ${levelOf(risk.level).label.toLowerCase()}, score ${risk.score}: ${risk.reasons.map((m) => m.text).join('; ')}`}
              aria-pressed={selected === risk.key}
              className="cursor-pointer outline-none"
              onClick={() => onSelect(risk)}
              onKeyDown={(e) => press(e, risk)}
              onMouseEnter={() => setHover(risk.key)}
              onMouseLeave={() => setHover(null)}
              onFocus={() => setHover(risk.key)}
              onBlur={() => setHover(null)}
            >
              <circle cx={x} cy={y} r={14} fill="transparent" />
              {(selected === risk.key || hover === risk.key) && <circle cx={x} cy={y} r={r + 5} fill="none" stroke="var(--accent)" strokeWidth={2} />}
              <Mark level={risk.level} x={x} y={y} r={r} />
            </g>
          ))}
        </svg>
        {tip && (
          <div
            className="pointer-events-none absolute z-10 w-60 rounded-lg border border-[color:var(--border-subtle)] bg-[color:var(--bg-surface)] p-2.5 text-xs shadow-lg"
            style={{ left: `${(tip.x / SIZE) * 100}%`, top: `${(tip.y / SIZE) * 100}%`, transform: `translate(${tip.x > C ? 'calc(-100% - 16px)' : '16px'}, -50%)` }}
          >
            <div className="font-semibold">{tip.risk.title}</div>
            <div className="text-[color:var(--text-muted)]">{levelOf(tip.risk.level).label}, score {tip.risk.score}{tip.risk.trend ? `. ${trendText(tip.risk.trend)!.text}` : ''}</div>
            <ul className="mt-1 space-y-0.5">{tip.risk.reasons.slice(0, 3).map((m) => <li key={m.signal}>{m.text}</li>)}</ul>
          </div>
        )}
      </div>
      <div className="mt-3 flex flex-wrap justify-center gap-x-5 gap-y-1 text-xs text-[color:var(--text-muted)]">
        {LEVELS.map((l) => (
          <span key={l.id} className="inline-flex items-center gap-1.5">
            <LevelMark level={l.id} /> {l.label}: {l.hint}
          </span>
        ))}
        <span>Bigger is worse. Worst first, clockwise.</span>
      </div>
      {hidden > 0 && <p className="mt-1 text-center text-xs text-[color:var(--text-muted)]">{hidden} smaller {hidden === 1 ? 'risk is' : 'risks are'} only in the list.</p>}
    </div>
  );
}

export function LevelMark({ level }: { level: Risk['level'] }) {
  return (
    <svg viewBox="0 0 20 20" className="h-3.5 w-3.5 shrink-0" aria-hidden>
      <Mark level={level} x={10} y={10} r={8} />
    </svg>
  );
}
