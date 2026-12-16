import { useEffect, useState } from "react";

interface ConfettiPopProps {
  readonly burstKey: number;
}

interface ConfettiPiece {
  readonly id: number;
  readonly dx: number;
  readonly dy: number;
  readonly rot: number;
  readonly color: string;
  readonly width: number;
  readonly height: number;
  readonly delayMs: number;
}

const CONFETTI_COLORS = [
  "#187954",
  "#269c6f",
  "#d49b27",
  "#e6ede8",
  "#145e41",
  "#c97a2b",
] as const;

export function ConfettiPop({ burstKey }: ConfettiPopProps) {
  const [pieces, setPieces] = useState<readonly ConfettiPiece[]>([]);

  useEffect(() => {
    if (burstKey <= 0) {
      return;
    }
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      return;
    }
    const generated: ConfettiPiece[] = Array.from({ length: 34 }, (_, idx) => {
      const angle = (idx / 34) * Math.PI * 2 + (idx % 3) * 0.18;
      const velocity = 75 + (idx % 5) * 32;
      return {
        id: idx,
        dx: Math.round(Math.cos(angle) * velocity),
        dy: Math.round(Math.sin(angle) * velocity - 42),
        rot: (idx * 57) % 360,
        color: CONFETTI_COLORS[idx % CONFETTI_COLORS.length]!,
        width: idx % 2 === 0 ? 8 : 6,
        height: idx % 3 === 0 ? 13 : 8,
        delayMs: (idx % 6) * 18,
      };
    });
    setPieces(generated);
    const timer = window.setTimeout(() => setPieces([]), 1250);
    return () => window.clearTimeout(timer);
  }, [burstKey]);

  if (pieces.length === 0) {
    return null;
  }

  return (
    <div className="confetti-stage" aria-hidden="true" data-testid="confetti-pop">
      {pieces.map((piece) => (
        <span
          key={`${burstKey}-${piece.id}`}
          className="confetti-piece"
          style={
            {
              "--cf-dx": `${piece.dx}px`,
              "--cf-dy": `${piece.dy}px`,
              "--cf-rot": `${piece.rot}deg`,
              "--cf-delay": `${piece.delayMs}ms`,
              backgroundColor: piece.color,
              width: `${piece.width}px`,
              height: `${piece.height}px`,
            } as React.CSSProperties
          }
        />
      ))}
    </div>
  );
}
