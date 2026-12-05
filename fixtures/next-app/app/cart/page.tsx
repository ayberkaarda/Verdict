import Link from 'next/link';

export const dynamic = 'force-dynamic';

// SEEDED visual change (scenario toggle): VISUAL_CHANGE=1 adds a tall coloured banner above the
// cart, a CSS change that alters well over 10 % of the viewport. Unset, the page renders as before.
export default function Cart() {
  const changed = process.env.VISUAL_CHANGE === '1';
  return (
    <section
      style={changed ? { background: '#ffd23f', paddingTop: 160, paddingBottom: 40 } : undefined}
    >
      <h1>Cart</h1>
      <p>Your cart is empty.</p>
      <Link href="/products">Continue shopping</Link>
    </section>
  );
}
