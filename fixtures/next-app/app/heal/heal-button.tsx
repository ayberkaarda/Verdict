'use client';

import { useState } from 'react';

export function HealButton({ variant }: { variant: '' | 'a' | 'b' }) {
  const [done, setDone] = useState(false);
  const place = (): void => {
    setDone(true);
  };
  return (
    <div>
      {variant === '' && (
        <button type="button" data-testid="checkout" onClick={place}>
          Place order
        </button>
      )}
      {variant === 'a' && (
        <button type="button" data-testid="checkout" onClick={place}>
          Complete purchase
        </button>
      )}
      {variant === 'b' && (
        <>
          <button type="button" onClick={place}>
            Confirm purchase
          </button>
          <button type="button" onClick={place}>
            Place order later
          </button>
        </>
      )}
      {done && <p role="status">Order placed</p>}
    </div>
  );
}
