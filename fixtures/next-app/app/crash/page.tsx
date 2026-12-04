'use client';

import { useEffect, useState } from 'react';

export default function Crash() {
  const [deal, setDeal] = useState<{ title: string } | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    setReady(true);
  }, []);

  // SEEDED page_error: after hydration the render dereferences null and throws
  const title = ready ? deal!.title : 'Loading deal...';
  void setDeal;
  return <h1>{title}</h1>;
}
