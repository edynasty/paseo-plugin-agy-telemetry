/**
 * Original Antigravity Console mark ("Stack"): two offset rounded-diamond blades
 * (an ice-white upper blade with a sky-blue status dot over a frosted glass layer)
 * on a deep midnight squircle.
 */
const TOP_BLADE =
  "M 46.95 41.54 Q 50.00 38.00 54.68 38.00 L 85.05 38.00 Q 105.00 38.00 91.98 53.12 L 77.05 70.46 Q 74.00 74.00 69.32 74.00 L 38.95 74.00 Q 19.00 74.00 32.02 58.88 Z";
const BOTTOM_BLADE =
  "M 52.95 57.54 Q 56.00 54.00 60.68 54.00 L 91.05 54.00 Q 111.00 54.00 97.98 69.12 L 83.05 86.46 Q 80.00 90.00 75.32 90.00 L 44.95 90.00 Q 25.00 90.00 38.02 74.88 Z";

const ANTIGRAVITY_ARCH =
  "M89.6992 93.695C94.3659 97.195 101.366 94.8617 94.9492 88.445C75.6992 69.7783 79.7825 18.445 55.8659 18.445C31.9492 18.445 36.0325 69.7783 16.7825 88.445C9.78251 95.445 17.3658 97.195 22.0325 93.695C40.1159 81.445 38.9492 59.8617 55.8659 59.8617C72.7825 59.8617 71.6159 81.445 89.6992 93.695Z";

const logoSvgCache = new Map<string, string>();

/**
 * Generates an inline SVG with distinct `<defs>` IDs per surface so a hidden (`display: none`)
 * sidebar icon never shadows visible gradient references on Web/Electron.
 */
export function antigravityLogoSvg(scope = "main"): string {
  const key = `console:${scope}`;
  const cached = logoSvgCache.get(key);
  if (cached !== undefined) return cached;
  const s = scope ? `-${scope}` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128" fill="none">
<defs>
<radialGradient id="ac-bg${s}" cx="50%" cy="16%" r="88%">
<stop offset="0%" stop-color="#272F42"/>
<stop offset="52%" stop-color="#151A26"/>
<stop offset="100%" stop-color="#0D1018"/>
</radialGradient>
<linearGradient id="ac-top${s}" x1="26" y1="38" x2="98" y2="74" gradientUnits="userSpaceOnUse">
<stop offset="0%" stop-color="#F8FAFC"/>
<stop offset="58%" stop-color="#EFF4F9"/>
<stop offset="100%" stop-color="#DFE7F2"/>
</linearGradient>
<linearGradient id="ac-glass${s}" x1="34" y1="54" x2="104" y2="90" gradientUnits="userSpaceOnUse">
<stop offset="0%" stop-color="#E2E8F0" stop-opacity="0.40"/>
<stop offset="55%" stop-color="#94A3B8" stop-opacity="0.28"/>
<stop offset="100%" stop-color="#64748B" stop-opacity="0.24"/>
</linearGradient>
<linearGradient id="ac-glass-rim${s}" x1="30" y1="54" x2="106" y2="90" gradientUnits="userSpaceOnUse">
<stop offset="0%" stop-color="#FFFFFF" stop-opacity="0.72"/>
<stop offset="48%" stop-color="#CBD5E1" stop-opacity="0.28"/>
<stop offset="100%" stop-color="#FFFFFF" stop-opacity="0.62"/>
</linearGradient>
<linearGradient id="ac-dot${s}" x1="87.5" y1="43" x2="93.5" y2="49" gradientUnits="userSpaceOnUse">
<stop offset="0%" stop-color="#93C5FD"/>
<stop offset="100%" stop-color="#60A5FA"/>
</linearGradient>
</defs>
<rect x="0" y="0" width="128" height="128" rx="28" fill="url(#ac-bg${s})"/>
<rect x="0.5" y="0.5" width="127" height="127" rx="27.5" stroke="#FFFFFF" stroke-opacity="0.06" stroke-width="1"/>
<path d="${TOP_BLADE}" fill="url(#ac-top${s})"/>
<circle cx="90.5" cy="46" r="3" fill="url(#ac-dot${s})"/>
<path d="${BOTTOM_BLADE}" fill="url(#ac-glass${s})" stroke="url(#ac-glass-rim${s})" stroke-width="1.25"/>
</svg>`;
  logoSvgCache.set(key, svg);
  return svg;
}

/**
 * Official Antigravity arch logo (blue body with green-yellow-orange-red crown).
 * Uses distinct `<defs>` IDs per surface so hidden SVGs never shadow visible gradients/masks.
 */
export function antigravityBrandLogoSvg(scope = "main"): string {
  const key = `brand:${scope}`;
  const cached = logoSvgCache.get(key);
  if (cached !== undefined) return cached;
  const s = scope ? `-${scope}` : "";
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8.8 10.5 94 94">
<defs>
<linearGradient id="agy-body${s}" x1="0" y1="0" x2="0" y2="1">
<stop offset="0" stop-color="#3A78EF"/>
<stop offset="1" stop-color="#5E9DF9"/>
</linearGradient>
<linearGradient id="agy-crown${s}" x1="0.1" y1="0" x2="0.9" y2="0">
<stop offset="0" stop-color="#34A853"/>
<stop offset="0.38" stop-color="#8BC34A"/>
<stop offset="0.52" stop-color="#FBBC04"/>
<stop offset="0.72" stop-color="#F57C1F"/>
<stop offset="1" stop-color="#EA4335"/>
</linearGradient>
<linearGradient id="agy-fade${s}" x1="0" y1="0" x2="0" y2="1">
<stop offset="0.18" stop-color="#ffffff" stop-opacity="1"/>
<stop offset="0.5" stop-color="#ffffff" stop-opacity="0"/>
</linearGradient>
<mask id="agy-mask${s}" maskUnits="userSpaceOnUse" x="0" y="0" width="120" height="120">
<rect x="0" y="0" width="120" height="120" fill="url(#agy-fade${s})"/>
</mask>
</defs>
<path d="${ANTIGRAVITY_ARCH}" fill="url(#agy-body${s})"/>
<path d="${ANTIGRAVITY_ARCH}" fill="url(#agy-crown${s})" mask="url(#agy-mask${s})"/>
</svg>`;
  logoSvgCache.set(key, svg);
  return svg;
}

/** Official monochrome Antigravity arch mark matching Paseo's built-in provider icon. */
export const antigravityBrandMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path transform="translate(12 12) scale(0.24) translate(-55.738 -56.945)" d="${ANTIGRAVITY_ARCH}"/></svg>`;

/** Official Anthropic Claude starburst mark (monochrome, crisp at 14px). */
export const claudeBrandMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z"/></svg>`;

/** Claude 12-ray starburst symbol (exact official SVG from Paseo claude-usage-source). */
export const claudeStarburstMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor"><path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"/></svg>`;

/** Official Oh My Pi mark (exact SVG from Paseo omp-usage-source). */
export const ompBrandMark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="4 4 56 56" fill="currentColor"><path d="M10 14h44v9H43v33h-9V23h-9v22h-9V23H10z"/></svg>`;
