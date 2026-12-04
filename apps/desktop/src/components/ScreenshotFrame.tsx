import { useId, useState } from 'react';
import type { EvidenceReadResult, ScreenshotOutline } from '../engine/history-types';
import type { Resource } from '../ui/use-resource';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { ExternalLinkIcon, ImageIcon } from './icons';
import { Panel } from './primitives';

/** A data URL for an image evidence item, or `undefined` for anything that is not one. */
export function imageSource(result: EvidenceReadResult | undefined): string | undefined {
  if (result?.ok !== true || result.content.type !== 'image') {
    return undefined;
  }
  return `data:${result.content.mimeType};base64,${result.content.base64}`;
}

function Shot({
  src,
  alt,
  width,
  height,
  outlines,
}: {
  src: string;
  alt: string;
  width: number;
  height: number;
  outlines: readonly ScreenshotOutline[];
}) {
  return (
    <div className="relative overflow-hidden rounded-card border border-line bg-bg-0">
      <img src={src} alt={alt} className="block h-auto w-full" draggable={false} />
      {outlines.map((outline) => (
        <span
          key={`${String(outline.x)}:${String(outline.y)}`}
          title={outline.label}
          aria-hidden
          className="absolute rounded-[5px] border-2 border-failed shadow-[0_0_0_3px_rgb(242_107_94/0.22)]"
          style={{
            left: `${String((outline.x / width) * 100)}%`,
            top: `${String((outline.y / height) * 100)}%`,
            width: `${String((outline.width / width) * 100)}%`,
            height: `${String((outline.height / height) * 100)}%`,
          }}
        />
      ))}
    </div>
  );
}

/**
 * The screenshot taken after the failing step, with the elements tied to the failure outlined;
 * "Open full size" shows it in a dialog.
 */
export function ScreenshotFrame({
  image,
  caption,
  width,
  height,
  outlines,
  className,
}: {
  image: Resource<EvidenceReadResult> | null;
  caption: string;
  width: number;
  height: number;
  outlines: readonly ScreenshotOutline[];
  className?: string;
}) {
  const titleId = useId();
  const [open, setOpen] = useState(false);
  const result = image?.status === 'ready' ? image.data : undefined;
  const src = imageSource(result);
  const alt = `Screenshot ${caption}`;

  return (
    <Panel
      title="Screenshot"
      titleId={titleId}
      className={className}
      right={
        src === undefined ? null : (
          <Button
            variant="ghost"
            size="sm"
            icon={<ExternalLinkIcon />}
            onClick={() => {
              setOpen(true);
            }}
          >
            Open full size
          </Button>
        )
      }
    >
      <div className="p-4 pb-3">
        {src !== undefined ? (
          <Shot src={src} alt={alt} width={width} height={height} outlines={outlines} />
        ) : (
          <div
            className="grid place-items-center rounded-card border border-line bg-bg-2 text-small text-text-3"
            style={{ aspectRatio: `${String(width)} / ${String(height)}` }}
          >
            <span className="flex items-center gap-2">
              <ImageIcon aria-hidden className="size-4" />
              {image === null
                ? 'No screenshot for this result'
                : image.status === 'loading'
                  ? 'Loading screenshot…'
                  : image.status === 'error'
                    ? image.message
                    : result?.ok === false
                      ? result.message
                      : 'This evidence is not an image'}
            </span>
          </div>
        )}
        <p className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-1 text-small text-text-3">
          <span className="text-text-2">{caption}</span>
          {outlines.length === 0 ? null : (
            <span className="flex items-center gap-1.5 text-text-2">
              <span aria-hidden className="size-2.5 rounded-[2px] border-2 border-failed" />
              Elements tied to the failure
            </span>
          )}
        </p>
      </div>
      <Dialog
        open={open && src !== undefined}
        onClose={() => {
          setOpen(false);
        }}
        title="Screenshot"
        description={caption}
        width={1240}
        footer={
          <Button
            variant="secondary"
            className="ml-auto"
            onClick={() => {
              setOpen(false);
            }}
          >
            Close
          </Button>
        }
      >
        {src === undefined ? null : (
          <div className="mt-5 max-h-[70vh] overflow-auto">
            <Shot src={src} alt={alt} width={width} height={height} outlines={outlines} />
          </div>
        )}
      </Dialog>
    </Panel>
  );
}
