import { BAND_STROKE, scoreBand } from '../ui/status-style';

type RingSize = 40 | 72 | 120;

const STROKE: Record<RingSize, number> = { 40: 4, 72: 6, 120: 9 };

/**
 * Health score ring (sizes 40 / 72 / 120). The arc and number carry the band colour; n/a is an
 * empty track with "n/a", never a fake 100. The number is 30% of the ring size.
 */
export function ScoreRing({
  score,
  size,
  caption,
}: {
  /** [0, 1] or `null` for n/a. */
  score: number | null;
  size: RingSize;
  /** Under the number, inside the ring (120 only): "provisional" while a run is going. */
  caption?: string;
}) {
  const stroke = STROKE[size];
  const radius = (size - stroke) / 2;
  const circumference = 2 * Math.PI * radius;
  const band = scoreBand(score);
  const value = score === null ? null : Math.round(score * 100);
  const label =
    value === null
      ? 'Health score n/a'
      : `Health score ${String(value)}${caption === undefined ? '' : `, ${caption}`}`;

  return (
    <div
      role="img"
      aria-label={label}
      className="relative grid shrink-0 place-items-center"
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox={`0 0 ${String(size)} ${String(size)}`} aria-hidden>
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          strokeWidth={stroke}
          className="stroke-bg-3"
        />
        {value === null ? null : (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={radius}
            fill="none"
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={circumference}
            strokeDashoffset={circumference * (1 - value / 100)}
            transform={`rotate(-90 ${String(size / 2)} ${String(size / 2)})`}
            className={`status-colour ${BAND_STROKE[band]}`}
          />
        )}
      </svg>
      <div className="absolute inset-0 grid place-content-center text-center">
        <span
          className={`font-semibold tabular-nums ${value === null ? 'text-text-3' : 'text-text'}`}
          style={{
            fontSize: value === null ? Math.round(size * 0.22) : Math.round(size * 0.3),
            lineHeight: 1.05,
          }}
        >
          {value === null ? 'n/a' : String(value)}
        </span>
        {caption === undefined || size < 120 ? null : (
          <span className={`mt-1 text-small ${value === null ? 'text-text-3' : 'text-text-2'}`}>
            {caption}
          </span>
        )}
      </div>
    </div>
  );
}
