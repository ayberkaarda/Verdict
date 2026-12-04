import Link from 'next/link';

export default function Cart() {
  return (
    <section>
      <h1>Cart</h1>
      <p>Your cart is empty.</p>
      <Link href="/products">Continue shopping</Link>
    </section>
  );
}
