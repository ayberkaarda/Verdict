import { Link } from 'react-router-dom';

export function Home() {
  return (
    <section>
      <h1>Fixture Notes</h1>
      <p>A tiny notes app with a separate API.</p>
      <Link to="/items">See items</Link>
      {' | '}
      {/* SEEDED broken_link: no such route, falls through to the not-found page */}
      <a href="/archive/2020">Archive</a>
    </section>
  );
}
