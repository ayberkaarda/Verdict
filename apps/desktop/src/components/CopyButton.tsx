import { useEffect, useState } from 'react';
import { Button } from './Button';
import { CheckIcon, CopyIcon } from './icons';

/**
 * Copies `text` to the clipboard and says so for a moment. Used where the app cannot open a
 * folder or a link itself: the user gets the exact path or address instead.
 */
export function CopyButton({
  text,
  label,
  variant = 'ghost',
  size = 'sm',
  testId,
}: {
  text: string;
  label: string;
  variant?: 'ghost' | 'secondary' | 'primary';
  size?: 'sm' | 'md';
  testId?: string;
}) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') {
      return undefined;
    }
    const timer = setTimeout(() => {
      setState('idle');
    }, 1600);
    return () => {
      clearTimeout(timer);
    };
  }, [state]);
  return (
    <Button
      variant={variant}
      size={size}
      icon={state === 'copied' ? <CheckIcon /> : <CopyIcon />}
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => {
            setState('copied');
          },
          () => {
            setState('failed');
          },
        );
      }}
      aria-live="polite"
      data-testid={testId}
    >
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Copy failed' : label}
    </Button>
  );
}
