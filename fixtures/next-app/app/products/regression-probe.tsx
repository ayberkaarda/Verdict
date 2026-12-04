'use client';

import { useEffect, useState } from 'react';

// REGRESSION=1 target: a deferred callback throws after hydration, outside React's render, so the
// page stays rendered (same pattern as the seeded /crash defect).
export function RegressionProbe() {
  const [deal] = useState<{ title: string } | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      document.title = deal!.title;
    }, 0);
    return () => clearTimeout(timer);
  }, [deal]);
  return null;
}
