/* eslint-disable @next/next/no-img-element */
export default function About() {
  return (
    <section>
      <h1>About us</h1>
      {/* SEEDED a11y: image without alt text */}
      <img src="/shop.svg" width={120} height={80} />
      {/* SEEDED a11y: low contrast text (#bbbbbb on white) */}
      <p style={{ color: '#bbbbbb', background: '#ffffff' }}>
        We sell small things with big smiles.
      </p>
    </section>
  );
}
