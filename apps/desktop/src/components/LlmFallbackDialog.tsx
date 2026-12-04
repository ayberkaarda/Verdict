import { useRef, useState } from 'react';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { StopIcon, WarningIcon } from './icons';

/**
 * Shown while a run is live and its model provider cannot be used (SPEC §3.5). The engine waits
 * for the answer (`engine.run.llmFallback.answer`) while smoke tests go on: continue without a
 * model, or stop the run (it ends as cancelled, with the reason). Enter and exit go through
 * the Dialog's Presence motion, which falls back to a fade under reduced motion.
 */
export function LlmFallbackDialog({
  message,
  stopping,
  onContinue,
  onStop,
}: {
  /** Why the model cannot be used (redacted by the engine); `null` closes the dialog. */
  message: string | null;
  stopping: boolean;
  onContinue: () => void;
  onStop: () => void;
}) {
  const continueRef = useRef<HTMLButtonElement>(null);
  // Keep the last reason on screen while the dialog leaves.
  const [shown, setShown] = useState(message);
  if (message !== null && message !== shown) {
    setShown(message);
  }
  return (
    <Dialog
      open={message !== null}
      onClose={onContinue}
      initialFocus={continueRef}
      width={540}
      testId="llm-fallback"
      icon={<WarningIcon className="size-5" />}
      title="The model is unreachable"
      description="Verdict keeps testing with smoke tests only: no planned or generated tests in this run."
      footer={
        <div className="ml-auto flex gap-2">
          <Button
            variant="danger"
            icon={<StopIcon />}
            busy={stopping}
            onClick={onStop}
            data-testid="llm-fallback-stop"
          >
            Stop
          </Button>
          <Button
            ref={continueRef}
            variant="primary"
            onClick={onContinue}
            data-testid="llm-fallback-continue"
          >
            Continue without a model
          </Button>
        </div>
      }
    >
      <p
        className="mt-5 rounded-card bg-bg-2 px-4 py-3 font-mono text-mono break-words text-text-2"
        data-testid="llm-fallback-reason"
      >
        {message ?? shown}
      </p>
      <p className="mt-3 text-small text-text-3">
        Check that the provider is running, or pick another model in Settings for the next run.
      </p>
    </Dialog>
  );
}
