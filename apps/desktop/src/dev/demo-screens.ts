/**
 * Development fixture: screenshots for the preview's failure bundles, drawn as SVG and turned into
 * PNG in the browser (the engine sends PNG or JPEG). Never part of the desktop build's runtime.
 */

/** A 1×1 transparent PNG, used where no canvas exists (unit tests). */
const BLANK_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

const FONT = "font-family='Segoe UI, Helvetica, Arial, sans-serif'";

function esc(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function nav(cart: number): string {
  return `
  <rect width='1280' height='64' fill='#f6f4ef'/>
  <rect y='64' width='1280' height='1' fill='#dcd8cf'/>
  <text x='32' y='40' ${FONT} font-size='17' font-weight='700' letter-spacing='4' fill='#1d1b18'>NORTHWIND</text>
  <text x='196' y='40' ${FONT} font-size='16' fill='#4b4740'>Shop</text>
  <text x='258' y='40' ${FONT} font-size='16' fill='#4b4740'>Journal</text>
  <text x='1248' y='40' ${FONT} font-size='16' fill='#4b4740' text-anchor='end'>Cart (${String(cart)})</text>`;
}

function field(x: number, y: number, w: number, label: string, value: string): string {
  return `
  <text x='${String(x)}' y='${String(y)}' ${FONT} font-size='12' letter-spacing='1' fill='#6b665d'>${esc(label)}</text>
  <rect x='${String(x)}' y='${String(y + 12)}' width='${String(w)}' height='40' rx='4' fill='#ffffff' stroke='#cfcabf'/>
  <text x='${String(x + 14)}' y='${String(y + 38)}' ${FONT} font-size='16' fill='#1d1b18'>${esc(value)}</text>`;
}

/** The guest checkout after "Place order": the error toast and the order button. */
export function checkoutSvg(): string {
  return `<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800' viewBox='0 0 1280 800'>
  <rect width='1280' height='800' fill='#f6f4ef'/>
  ${nav(1)}
  <text x='32' y='140' ${FONT} font-size='26' font-weight='600' fill='#1d1b18'>Checkout</text>
  ${field(32, 182, 664, 'EMAIL', 'guest@example.test')}
  ${field(32, 282, 664, 'STREET ADDRESS', '12 Harbour Lane')}
  ${field(32, 382, 324, 'CITY', 'Bristol')}
  ${field(372, 382, 324, 'POSTCODE', 'BS1 4QA')}
  <rect x='748' y='112' width='500' height='320' rx='8' fill='#ffffff' stroke='#dcd8cf'/>
  <text x='772' y='156' ${FONT} font-size='18' font-weight='600' fill='#1d1b18'>Order summary</text>
  <text x='772' y='204' ${FONT} font-size='16' fill='#1d1b18'>Linen Overshirt × 1</text>
  <text x='1224' y='204' ${FONT} font-size='16' fill='#1d1b18' text-anchor='end'>£68.00</text>
  <text x='772' y='252' ${FONT} font-size='16' fill='#1d1b18'>Shipping</text>
  <text x='1224' y='252' ${FONT} font-size='16' fill='#1d1b18' text-anchor='end'>£4.95</text>
  <rect x='772' y='274' width='452' height='1' fill='#dcd8cf'/>
  <text x='772' y='306' ${FONT} font-size='16' font-weight='700' fill='#1d1b18'>Total</text>
  <text x='1224' y='306' ${FONT} font-size='16' font-weight='700' fill='#1d1b18' text-anchor='end'>£72.95</text>
  <rect x='772' y='334' width='452' height='54' rx='6' fill='#1d1b18'/>
  <text x='998' y='367' ${FONT} font-size='16' font-weight='600' fill='#ffffff' text-anchor='middle'>Place order</text>
  <rect x='840' y='84' width='392' height='50' rx='6' fill='#8f1d17'/>
  <text x='1036' y='115' ${FONT} font-size='16' fill='#ffffff' text-anchor='middle'>Something went wrong. Please try again.</text>
</svg>`;
}

/** Elements the guest checkout failure is tied to, in screenshot pixels. */
export const CHECKOUT_OUTLINES = [
  { x: 832, y: 76, width: 408, height: 66, label: 'Error toast "Something went wrong"' },
  { x: 764, y: 326, width: 468, height: 70, label: 'Place order button' },
];

/** A plain page of the demo shop with its path as the heading and an optional notice. */
export function pageSvg(path: string, notice?: { text: string; tone: 'error' | 'info' }): string {
  const blocks = [0, 1, 2]
    .map(
      (index) => `
  <rect x='${String(32 + index * 412)}' y='200' width='392' height='260' rx='8' fill='#ece8df'/>
  <rect x='${String(32 + index * 412)}' y='480' width='280' height='16' rx='4' fill='#dcd8cf'/>
  <rect x='${String(32 + index * 412)}' y='506' width='180' height='14' rx='4' fill='#e4e0d7'/>`,
    )
    .join('');
  const banner =
    notice === undefined
      ? ''
      : `<rect x='32' y='560' width='1216' height='56' rx='6' fill='${notice.tone === 'error' ? '#8f1d17' : '#1d1b18'}'/>
  <text x='56' y='594' ${FONT} font-size='16' fill='#ffffff'>${esc(notice.text)}</text>`;
  return `<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800' viewBox='0 0 1280 800'>
  <rect width='1280' height='800' fill='#f6f4ef'/>
  ${nav(1)}
  <text x='32' y='150' ${FONT} font-size='28' font-weight='600' fill='#1d1b18'>${esc(path)}</text>
  ${blocks}
  ${banner}
</svg>`;
}

/** Base64 PNG of an SVG drawing, through a canvas; a blank pixel where there is no DOM. */
export async function svgToPngBase64(svg: string, width: number, height: number): Promise<string> {
  if (typeof document === 'undefined' || typeof Image === 'undefined') {
    return BLANK_PNG;
  }
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  if (context === null) {
    return BLANK_PNG;
  }
  context.drawImage(image, 0, 0, width, height);
  return canvas.toDataURL('image/png').replace(/^data:image\/png;base64,/, '');
}

/**
 * The checkout as a kept page for the visual check (no error toast). The baseline has a promo
 * code row in the order summary; this run's capture dropped it, so the total and the button move
 * up.
 */
export function checkoutVisualSvg(version: 'baseline' | 'candidate'): string {
  const promo = version === 'baseline';
  const shift = promo ? 48 : 0;
  return `<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800' viewBox='0 0 1280 800'>
  <rect width='1280' height='800' fill='#f6f4ef'/>
  ${nav(1)}
  <text x='32' y='140' ${FONT} font-size='26' font-weight='600' fill='#1d1b18'>Checkout</text>
  ${field(32, 182, 664, 'EMAIL', 'guest@example.test')}
  ${field(32, 282, 664, 'STREET ADDRESS', '12 Harbour Lane')}
  ${field(32, 382, 324, 'CITY', 'Bristol')}
  ${field(372, 382, 324, 'POSTCODE', 'BS1 4QA')}
  <rect x='748' y='112' width='500' height='${String(296 + shift)}' rx='8' fill='#ffffff' stroke='#dcd8cf'/>
  <text x='772' y='156' ${FONT} font-size='18' font-weight='600' fill='#1d1b18'>Order summary</text>
  <text x='772' y='204' ${FONT} font-size='16' fill='#1d1b18'>Linen Overshirt × 1</text>
  <text x='1224' y='204' ${FONT} font-size='16' fill='#1d1b18' text-anchor='end'>£68.00</text>
  <text x='772' y='252' ${FONT} font-size='16' fill='#1d1b18'>Shipping</text>
  <text x='1224' y='252' ${FONT} font-size='16' fill='#1d1b18' text-anchor='end'>£4.95</text>
  ${
    promo
      ? `<text x='772' y='300' ${FONT} font-size='16' fill='#1d1b18'>Promo code</text>
  <text x='1224' y='300' ${FONT} font-size='16' fill='#1d1b18' text-anchor='end'>Apply</text>`
      : ''
  }
  <rect x='772' y='${String(274 + shift)}' width='452' height='1' fill='#dcd8cf'/>
  <text x='772' y='${String(306 + shift)}' ${FONT} font-size='16' font-weight='700' fill='#1d1b18'>Total</text>
  <text x='1224' y='${String(306 + shift)}' ${FONT} font-size='16' font-weight='700' fill='#1d1b18' text-anchor='end'>£72.95</text>
  <rect x='772' y='${String(330 + shift)}' width='452' height='54' rx='6' fill='#1d1b18'/>
  <text x='998' y='${String(363 + shift)}' ${FONT} font-size='16' font-weight='600' fill='#ffffff' text-anchor='middle'>Place order</text>
</svg>`;
}

/** The diff of the checkout captures: the baseline dimmed, changed pixels in red. */
export function checkoutDiffSvg(): string {
  const base = checkoutVisualSvg('baseline')
    .replace(/^<svg[^>]*>/, '')
    .replace(/<\/svg>$/, '');
  return `<svg xmlns='http://www.w3.org/2000/svg' width='1280' height='800' viewBox='0 0 1280 800'>
  <g opacity='0.18'>${base}</g>
  <rect width='1280' height='800' fill='#1b2028' opacity='0.55'/>
  <rect x='772' y='284' width='452' height='26' fill='#ff2a2a'/>
  <rect x='772' y='290' width='452' height='26' fill='#ff2a2a' opacity='0.8'/>
  <rect x='772' y='326' width='452' height='16' fill='#ff2a2a'/>
  <rect x='772' y='378' width='452' height='54' fill='#ff2a2a'/>
  <rect x='748' y='404' width='500' height='4' fill='#ff2a2a'/>
</svg>`;
}

/** A plain page drawn at another height, for the size-mismatch visual check. */
export function tallPageSvg(path: string, height: number): string {
  return pageSvg(path)
    .replace(
      /height='800' viewBox='0 0 1280 800'/,
      `height='${String(height)}' viewBox='0 0 1280 ${String(height)}'`,
    )
    .replace(/<rect width='1280' height='800'/, `<rect width='1280' height='${String(height)}'`);
}
