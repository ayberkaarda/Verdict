import { Link, Route, Routes } from 'react-router-dom';
import { Home } from './pages/Home';
import { Items } from './pages/Items';
import { Report } from './pages/Report';
import { Profile } from './pages/Profile';

export function App() {
  return (
    <>
      <nav aria-label="Main" style={{ display: 'flex', gap: 16, padding: 16 }}>
        <Link to="/">Home</Link>
        <Link to="/items">Items</Link>
        <Link to="/report">Report</Link>
        <Link to="/profile">Profile</Link>
      </nav>
      <main style={{ padding: 16 }}>
        <Routes>
          <Route path="/" element={<Home />} />
          <Route path="/items" element={<Items />} />
          <Route path="/report" element={<Report />} />
          <Route path="/profile" element={<Profile />} />
          <Route path="*" element={<h1>Not found</h1>} />
        </Routes>
      </main>
    </>
  );
}
