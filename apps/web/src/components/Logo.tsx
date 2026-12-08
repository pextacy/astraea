// Astraea brand: the star-scales emblem and the full logo (emblem + name), drawn as SVG files in
// public/brand/. The logo has a light and a dark variant, switched by the theme in globals.css.
/* eslint-disable @next/next/no-img-element -- static SVG brand files, no optimisation needed */

export function AstraeaMark({ size = 20, className }: { size?: number; className?: string }) {
  return <img src="/brand/astraea-mark.svg" width={size} height={size} className={className} alt="" aria-hidden="true" />;
}

/** Full logo: emblem and the name "Astraea". */
export function Wordmark() {
  return (
    <span className="wordmark">
      <img src="/brand/astraea-logo.svg" className="wordmark-img wordmark-light" alt="Astraea" />
      <img src="/brand/astraea-logo-dark.svg" className="wordmark-img wordmark-dark" alt="Astraea" />
    </span>
  );
}
