import Link from 'next/link';

export default function Home() {
  return (
    <section>
      <h1>Fixture Shop</h1>
      <p>Welcome to the demo store.</p>
      <ul>
        <li><Link href="/products">Browse products</Link></li>
        <li><Link href="/crash">Featured deal</Link></li>
        {/* SEEDED broken_link: this route does not exist */}
        <li><Link href="/deals/spring-sale">Spring sale</Link></li>
      </ul>
    </section>
  );
}
