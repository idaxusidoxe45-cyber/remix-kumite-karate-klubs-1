import React from 'react';

interface InteractiveRepelCardProps {
  key?: React.Key;
  children: React.ReactNode;
  className?: string;
  onClick?: () => void;
  maxShift?: number;
  maxRotate?: number;
}

/**
 * Lightweight card wrapper.
 *
 * The previous 3D tilt/repel effect used per-card pointer listeners, rAF loops and a
 * 460ms transform transition that lagged behind the cursor and blurred text/photos.
 * Cards now stay still; buttons inside them keep their own fast press feedback.
 * Props `maxShift`/`maxRotate` remain accepted for backwards compatibility.
 */
export default function InteractiveRepelCard({
  children,
  className = '',
  onClick,
}: InteractiveRepelCardProps) {
  return (
    <div
      data-interactive={onClick ? 'true' : undefined}
      onClick={onClick}
      className={`${onClick ? 'cursor-pointer active:scale-[0.985]' : ''} ${className}`}
    >
      {children}
    </div>
  );
}
