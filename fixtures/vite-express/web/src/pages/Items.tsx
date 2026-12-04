import { useEffect, useState } from 'react';

interface Item { id: number; name: string }

export function Items() {
  const [items, setItems] = useState<Item[]>([]);
  useEffect(() => {
    fetch('/api/items').then((r) => r.json()).then(setItems).catch(() => setItems([]));
  }, []);
  return (
    <section>
      <h1>Items</h1>
      <ul>{items.map((i) => <li key={i.id}>{i.name}</li>)}</ul>
    </section>
  );
}
