import Link from 'next/link';
import { RegressionProbe } from './regression-probe';

export const dynamic = 'force-dynamic';

const items = [
  { id: 1, name: 'Mug', price: 9 },
  { id: 2, name: 'Poster', price: 14 },
  { id: 3, name: 'Sticker pack', price: 4 },
];

export default function Products() {
  return (
    <section>
      <h1>Products</h1>
      <ul>
        {items.map((p) => (
          <li key={p.id}>{p.name} - ${p.price}</li>
        ))}
      </ul>
      <Link href="/cart">Go to cart</Link>
      {process.env.REGRESSION === '1' && <RegressionProbe />}
    </section>
  );
}
