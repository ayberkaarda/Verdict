'use client';

import { useEffect, useState } from 'react';

export default function Crash() {
  const [deal] = useState<{ title: string } | null>(null);

  useEffect(() => {
    // SEEDED page_error: after hydration a deferred callback dereferences null and throws an
    // uncaught TypeError. It runs outside React's render, so the page itself stays rendered and
    // the framework's fallback error document (which carries its own a11y issues) never
    // replaces it: the page error is the only defect on this page.
    const timer = setTimeout(() => {
      document.title = deal!.title;
    }, 0);
    return () => clearTimeout(timer);
  }, [deal]);

  return <h1>Featured deal</h1>;
}
