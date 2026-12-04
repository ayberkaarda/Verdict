import { useEffect, useState } from 'react';

export function Profile() {
  const [user] = useState<{ name: string } | null>(null);
  useEffect(() => {
    // SEEDED page_error: after mount a deferred callback dereferences null and throws an
    // uncaught TypeError. It runs outside React's render, so the page stays on screen and the
    // seeded a11y defects below remain observable instead of being unmounted with the tree.
    const timer = setTimeout(() => {
      document.title = `Profile of ${user!.name}`;
    }, 0);
    return () => clearTimeout(timer);
  }, [user]);
  return (
    <section>
      <h1>Profile</h1>
      {/* SEEDED a11y: image without alt and low contrast text */}
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width={40} height={40} />
      <p style={{ color: '#bbbbbb', background: '#ffffff' }}>Loading profile...</p>
    </section>
  );
}
