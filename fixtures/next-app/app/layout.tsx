import type { ReactNode } from 'react';
import Link from 'next/link';

export const metadata = { title: 'Fixture Shop', description: 'Verdict demo fixture' };

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: 'sans-serif', margin: 0 }}>
        <header>
          <nav aria-label="Main" style={{ display: 'flex', gap: 16, padding: 16 }}>
            <Link href="/">Home</Link>
            <Link href="/products">Products</Link>
            <Link href="/cart">Cart</Link>
            <Link href="/orders">Orders</Link>
            <Link href="/about">About</Link>
          </nav>
        </header>
        <main style={{ padding: 16 }}>{children}</main>
      </body>
    </html>
  );
}
