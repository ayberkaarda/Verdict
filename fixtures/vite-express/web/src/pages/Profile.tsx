import { useEffect, useState } from 'react';

export function Profile() {
  const [user, setUser] = useState<{ name: string } | null>(null);
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  void setUser;
  // SEEDED page_error: after mount the render dereferences null and throws
  const name = ready ? user!.name : 'Loading profile...';
  return (
    <section>
      <h1>Profile</h1>
      {/* SEEDED a11y: image without alt and low contrast text */}
      <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" width={40} height={40} />
      <p style={{ color: '#bbbbbb', background: '#ffffff' }}>{name}</p>
    </section>
  );
}
