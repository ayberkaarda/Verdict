import { type ButtonHTMLAttributes, type ReactNode, forwardRef } from 'react';
import { SpinnerIcon } from './icons';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';
type Size = 'sm' | 'md' | 'lg';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: Variant;
  size?: Size;
  /** Leading icon; replaced by a spinner while `busy`. */
  icon?: ReactNode;
  /** Shows the busy indicator (after a short delay) and blocks further presses. */
  busy?: boolean;
}

/** Button with press feedback and colour-only hover (see `.btn` in index.css). */
export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  {
    variant = 'secondary',
    size = 'md',
    icon,
    busy = false,
    disabled,
    className,
    children,
    type = 'button',
    ...rest
  },
  ref,
) {
  const classes = ['btn', `btn-${variant}`, size === 'md' ? '' : `btn-${size}`, className ?? '']
    .filter(Boolean)
    .join(' ');
  return (
    <button
      ref={ref}
      type={type}
      className={classes}
      disabled={disabled === true || busy}
      aria-busy={busy || undefined}
      {...rest}
    >
      {icon !== undefined || busy ? (
        <span className="grid size-4 place-items-center">
          {busy ? <SpinnerIcon className="spinner" /> : icon}
        </span>
      ) : null}
      {children}
    </button>
  );
});
