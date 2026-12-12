/**
 * Approved MEDIMART / BELLO360 identity.
 *
 * The logo lives in `assets/branding/medimart-bello360.svg` (source of truth, also used by the
 * Android splash, the Windows splash and the icon generator). The components below render the same
 * geometry inline so the application has no extra network request, cannot flash a broken image, and
 * can recolour the wordmark for dark surfaces while keeping the official palette.
 *
 * Palette (from the approved file):
 *   navy  #0B347B   → wordmark "MEDI", cart outline
 *   green #118447   → wordmark "MART"
 *   gold  #F4C542   → BELLO360 "360", badge rule
 *   blue gradient   → #1675D1 → #082B70 (cart body)
 *   green gradient  → #24B65B → #087A3A (swoosh)
 */

import { LOGO_PALETTE } from './brandPalette';

let gradientSeed = 0;

/**
 * The cart + medical cross + gold swoosh, drawn to the approved viewBox (0 0 340 260 area at
 * translate(38 82)). `title` becomes the accessible name.
 */
export function MediMartMark({
  size = 40,
  title = 'MEDIMART',
  className = '',
  variant = 'plain',
}: {
  size?: number;
  title?: string;
  className?: string;
  /** `plain` renders on the logo's own tile; `inverse` for a dark surface. */
  variant?: 'plain' | 'inverse';
}) {
  const id = `medimart-mark-${++gradientSeed}`;
  return (
    <svg
      className={className}
      width={size}
      height={size}
      viewBox="0 0 340 260"
      role="img"
      aria-label={title}
    >
      <defs>
        <linearGradient id={`${id}-blue`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={LOGO_PALETTE.blueLight} />
          <stop offset="1" stopColor={LOGO_PALETTE.blueDeep} />
        </linearGradient>
        <linearGradient id={`${id}-gold`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#F5C94A" />
          <stop offset="1" stopColor={LOGO_PALETTE.goldDeep} />
        </linearGradient>
      </defs>
      <g>
        <path
          d="M8 15h45l22 142c3 18 17 30 35 30h155"
          fill="none"
          stroke={variant === 'inverse' ? '#FFFFFF' : LOGO_PALETTE.navy}
          strokeWidth="17"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M72 48h222l-27 105H91z"
          fill={`url(#${id}-blue)`}
          stroke={LOGO_PALETTE.navy}
          strokeWidth="8"
          strokeLinejoin="round"
        />
        <path d="M160 71v59M131 100h58" stroke="#fff" strokeWidth="17" strokeLinecap="round" />
        <circle cx="124" cy="210" r="19" fill={LOGO_PALETTE.navy} />
        <circle cx="238" cy="210" r="19" fill={LOGO_PALETTE.navy} />
        <path
          d="M82 29C155 -26 250 -16 301 19"
          fill="none"
          stroke={`url(#${id}-gold)`}
          strokeWidth="13"
          strokeLinecap="round"
        />
        <path
          d="M291 16c-33 34-78 62-132 81"
          fill="none"
          stroke="#E9A900"
          strokeWidth="6"
          strokeLinecap="round"
        />
      </g>
    </svg>
  );
}

/**
 * The complete lockup: mark, MEDI/MART wordmark, the BELLO360 badge and the tagline. Used on the
 * login screen, splash screens and documents, where the identity is the point.
 */
export function MediMartLogo({
  width = 260,
  inverse = false,
  tagline = true,
  badge = true,
  className = '',
}: {
  width?: number;
  inverse?: boolean;
  tagline?: boolean;
  badge?: boolean;
  className?: string;
}) {
  const id = `medimart-logo-${++gradientSeed}`;
  return (
    <svg
      className={className}
      width={width}
      height={(width * 420) / 1200}
      viewBox="0 0 1200 420"
      role="img"
      aria-label="MEDIMART — BELLO360. Smart Business. Better Life."
    >
      <defs>
        <linearGradient id={`${id}-blue`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={LOGO_PALETTE.blueLight} />
          <stop offset="1" stopColor={LOGO_PALETTE.blueDeep} />
        </linearGradient>
        <linearGradient id={`${id}-green`} x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor={LOGO_PALETTE.greenLight} />
          <stop offset="1" stopColor={LOGO_PALETTE.greenDeep} />
        </linearGradient>
        <linearGradient id={`${id}-gold`} x1="0" y1="0" x2="1" y2="0">
          <stop offset="0" stopColor="#F5C94A" />
          <stop offset="1" stopColor={LOGO_PALETTE.goldDeep} />
        </linearGradient>
      </defs>
      <g transform="translate(38 82)">
        <path
          d="M8 15h45l22 142c3 18 17 30 35 30h155"
          fill="none"
          stroke={inverse ? '#FFFFFF' : LOGO_PALETTE.navy}
          strokeWidth="17"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M72 48h222l-27 105H91z"
          fill={`url(#${id}-blue)`}
          stroke={inverse ? '#FFFFFF' : LOGO_PALETTE.navy}
          strokeWidth="8"
          strokeLinejoin="round"
        />
        <path d="M160 71v59M131 100h58" stroke="#fff" strokeWidth="17" strokeLinecap="round" />
        <circle cx="124" cy="210" r="19" fill={inverse ? '#FFFFFF' : LOGO_PALETTE.navy} />
        <circle cx="238" cy="210" r="19" fill={inverse ? '#FFFFFF' : LOGO_PALETTE.navy} />
        <path
          d="M82 29C155 -26 250 -16 301 19"
          fill="none"
          stroke={`url(#${id}-gold)`}
          strokeWidth="13"
          strokeLinecap="round"
        />
        <path
          d="M291 16c-33 34-78 62-132 81"
          fill="none"
          stroke="#E9A900"
          strokeWidth="6"
          strokeLinecap="round"
        />
      </g>
      <g fontFamily="Arial, Helvetica, sans-serif" fontWeight="800">
        <text
          x="385"
          y="190"
          fontSize="112"
          letterSpacing="-5"
          fill={inverse ? '#FFFFFF' : LOGO_PALETTE.navy}
        >
          MEDI
        </text>
        <text x="635" y="190" fontSize="112" letterSpacing="-5" fill={LOGO_PALETTE.greenLight}>
          MART
        </text>
      </g>
      {badge && (
        <>
          <rect x="390" y="218" width="510" height="92" rx="25" fill={LOGO_PALETTE.navy} />
          <rect
            x="395"
            y="223"
            width="500"
            height="82"
            rx="21"
            fill="none"
            stroke={`url(#${id}-gold)`}
            strokeWidth="5"
          />
          <text
            x="645"
            y="283"
            textAnchor="middle"
            fontFamily="Arial, Helvetica, sans-serif"
            fontSize="66"
            fontWeight="800"
            letterSpacing="1"
          >
            <tspan fill="#fff">BELLO</tspan>
            <tspan fill={LOGO_PALETTE.gold}>360</tspan>
          </text>
        </>
      )}
      {tagline && (
        <>
          <text
            x="645"
            y="365"
            textAnchor="middle"
            fontFamily="Arial, Helvetica, sans-serif"
            fontSize="30"
            fontWeight="600"
            letterSpacing="1.2"
            fill={inverse ? '#DCE8FF' : LOGO_PALETTE.tagline}
          >
            Smart Business. Better Life.
          </text>
          <path
            d="M455 385Q645 405 835 385"
            fill="none"
            stroke={`url(#${id}-green)`}
            strokeWidth="7"
            strokeLinecap="round"
          />
        </>
      )}
    </svg>
  );
}
