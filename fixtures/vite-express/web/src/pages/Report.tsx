import { useEffect, useState } from 'react';

export function Report() {
  const [status, setStatus] = useState('loading');
  useEffect(() => {
    // SEEDED server_error: /api/report throws on the server (logged with stack),
    // /api/stats answers 500 silently
    Promise.all([fetch('/api/report'), fetch('/api/stats')])
      .then(([a, b]) => setStatus(`report ${a.status}, stats ${b.status}`))
      .catch(() => setStatus('failed'));
  }, []);
  return (
    <section>
      <h1>Report</h1>
      <p>{status}</p>
    </section>
  );
}
