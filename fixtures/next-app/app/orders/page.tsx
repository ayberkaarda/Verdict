'use client';

import { useEffect, useState } from 'react';

export default function Orders() {
  const [status, setStatus] = useState('loading');

  useEffect(() => {
    // SEEDED server_error: /api/orders always answers 500
    fetch('/api/orders')
      .then((r) => setStatus(r.ok ? 'loaded' : `failed (${r.status})`))
      .catch(() => setStatus('failed'));
  }, []);

  return (
    <section>
      <h1>Orders</h1>
      <p>Status: {status}</p>
    </section>
  );
}
