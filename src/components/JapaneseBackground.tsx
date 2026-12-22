import React, { useEffect, useRef, useState } from 'react';

/**
 * Lightweight, cross-platform ambient Aka (Red) & Ao (Blue) Sumi-e background accents.
 * Uses pure GPU compositor CSS animations on both mobile and desktop,
 * automatically pauses when the browser tab is hidden, and honors reduced-motion.
 */
export default function JapaneseBackground() {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [paused, setPaused] = useState(false);

  useEffect(() => {
    const onVisibility = () => setPaused(document.hidden);
    document.addEventListener('visibilitychange', onVisibility);

    let rafId: number | null = null;
    const fineMq = window.matchMedia('(hover: hover) and (pointer: fine)');
    const reducedMq = window.matchMedia('(prefers-reduced-motion: reduce)');

    const onMouseMove = (e: MouseEvent) => {
      if (!fineMq.matches || reducedMq.matches || !containerRef.current) return;
      const clientX = e.clientX;
      const clientY = e.clientY;
      if (rafId !== null) return;
      rafId = requestAnimationFrame(() => {
        rafId = null;
        if (!containerRef.current) return;
        const px = ((clientX / window.innerWidth - 0.5) * 24).toFixed(1);
        const py = ((clientY / window.innerHeight - 0.5) * 24).toFixed(1);
        // One composited transform on the whole ambient layer; the orb keyframes stay
        // independent and are not recalculated on every mouse move.
        containerRef.current.style.transform = `translate3d(${px}px, ${py}px, 0)`;
      });
    };

    window.addEventListener('mousemove', onMouseMove, { passive: true });
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('mousemove', onMouseMove);
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, []);

  return (
    <div
      ref={containerRef}
      aria-hidden="true"
      data-paused={paused ? 'true' : 'false'}
      className="ambient-layer fixed inset-0 pointer-events-none z-0 overflow-hidden"
    >
      <div
        className="ambient-orb-primary absolute -top-24 -left-24 w-72 h-72 sm:w-[420px] sm:h-[420px] rounded-full opacity-25 sm:opacity-30"
        style={{
          background: 'radial-gradient(circle, rgba(220, 38, 38, 0.22) 0%, transparent 68%)',
        }}
      />
      <div
        className="ambient-orb-secondary absolute top-1/3 -right-24 w-72 h-72 sm:w-[460px] sm:h-[460px] rounded-full opacity-25 sm:opacity-30"
        style={{
          background: 'radial-gradient(circle, rgba(37, 99, 235, 0.2) 0%, transparent 68%)',
        }}
      />
    </div>
  );
}
