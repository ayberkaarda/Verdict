import { HealButton } from './heal-button';

export const dynamic = 'force-dynamic';

// SELF-HEAL target (not a seeded bug). HEAL_VARIANT selects the markup of the checkout button:
//   unset: <button data-testid="checkout">Place order</button>
//   a:     the label is renamed, the data-testid stays
//   b:     the data-testid is removed, the button is renamed and a look-alike button is added
export default function Heal() {
  const variant = process.env.HEAL_VARIANT ?? '';
  return (
    <section>
      <h1>Checkout</h1>
      <HealButton variant={variant === 'a' || variant === 'b' ? variant : ''} />
    </section>
  );
}
