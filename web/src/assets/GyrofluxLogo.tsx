// SPDX-License-Identifier: GPL-3.0-or-later

export interface GyrofluxLogoProps {
  /** Rendered square size in pixels. */
  size?: number;
  className?: string;
  /** Accessible title. When omitted the mark is treated as decorative. */
  title?: string;
}

/**
 * Gyroflux mark: a monochrome dual-axis gyroscope — outer gimbal ring, tilted
 * inner ring, centre pivot, and a horizon tick on each side. Pure currentColor,
 * no gradients, sharp from 16px to 512px.
 */
export function GyrofluxLogo({ size = 20, className, title }: GyrofluxLogoProps) {
  const labelled = Boolean(title);
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={labelled ? 'img' : undefined}
      aria-label={labelled ? title : undefined}
      aria-hidden={labelled ? undefined : true}
      focusable="false"
    >
      {labelled ? <title>{title}</title> : null}
      <circle cx="12" cy="12" r="8.5" />
      <ellipse cx="12" cy="12" rx="8.5" ry="3.1" transform="rotate(-32 12 12)" />
      <path d="M1.25 12h2.25M20.5 12h2.25" />
      <circle cx="12" cy="12" r="1.45" fill="currentColor" stroke="none" />
    </svg>
  );
}

export default GyrofluxLogo;
