import { useId, useRef, useState } from 'react';
import type { ConsentPrompt } from '../engine/providers-store';
import type { ProviderProfile } from '../engine/provider-types';
import { ROLE_INFO } from '../ui/providers';
import { Button } from './Button';
import { Dialog } from './Dialog';
import { CheckIcon, ChevronIcon, CloudIcon, ShieldIcon, WarningIcon } from './icons';

/** What leaves the machine, in the words the consent shows (SPEC §4.8). */
export function consentItems(prompt: Pick<ConsentPrompt, 'role'>): string[] {
  return [
    prompt.role === 'planner'
      ? 'A project summary, routes, forms and redacted source excerpts'
      : 'Redacted source excerpts near each failure',
    'Page text and ARIA snapshots',
    'Console, network and service log lines',
  ];
}

function consentHeading(prompt: Pick<ConsentPrompt, 'role'>): string {
  switch (prompt.role) {
    case 'planner':
      return 'What leaves this machine for each run';
    case 'analyzer':
      return 'What leaves this machine for each analysis';
    case undefined:
      return 'What leaves this machine once a role uses it';
  }
}

/**
 * The cloud provider consent (SPEC §4.8, DESIGN.md "Cloud consent dialog"): names the exact
 * origin, lists what leaves the machine, states the redaction caveat and per-origin storage, and
 * gates Allow behind an acknowledgement. Review mode shows a stored consent with Revoke.
 */
export function CloudConsentDialog({
  prompt,
  profile,
  busy,
  onAllow,
  onKeepLocal,
  onRevoke,
}: {
  prompt: ConsentPrompt | null;
  profile: ProviderProfile | undefined;
  busy: boolean;
  onAllow: () => void;
  onKeepLocal: () => void;
  onRevoke: (origin: string) => void;
}) {
  const keepRef = useRef<HTMLButtonElement>(null);
  const checkId = useId();
  const [acknowledged, setAcknowledged] = useState(false);
  // Keep the last prompt on screen while the dialog leaves.
  const [shown, setShown] = useState<ConsentPrompt | null>(prompt);
  if (prompt !== null && prompt !== shown) {
    // A new prompt starts unacknowledged.
    setShown(prompt);
    setAcknowledged(false);
  }
  const [shownProfile, setShownProfile] = useState(profile);
  if (profile !== undefined && profile !== shownProfile) {
    setShownProfile(profile);
  }
  const open = prompt !== null;
  const provider = profile ?? shownProfile;

  const current = prompt ?? shown;
  const review = current?.mode === 'review';
  const name =
    current?.viaOllamaCloud === true
      ? 'Ollama’s cloud service'
      : (provider?.label ?? 'this provider');
  const role = current?.role === undefined ? undefined : ROLE_INFO[current.role].label;
  const title = review
    ? `Cloud consent for ${provider?.label ?? 'this provider'}`
    : role === undefined
      ? `Allow requests to ${name}?`
      : `Use a cloud model for ${role}?`;

  return (
    <Dialog
      open={open}
      onClose={onKeepLocal}
      initialFocus={keepRef}
      width={580}
      testId="cloud-consent"
      icon={<CloudIcon className="size-5" />}
      title={title}
      description={
        current === null ? null : (
          <>
            Prompts, including redacted source excerpts, page text and logs,{' '}
            {review ? 'are' : 'will be'} sent to{' '}
            <code className="font-mono text-[13px] text-text" data-testid="consent-origin">
              {current.origin}
            </code>
            {current.viaOllamaCloud ? ', where Ollama runs this model' : ''}.
          </>
        )
      }
      footer={
        review ? (
          <>
            <Button
              variant="danger"
              onClick={() => {
                onRevoke(current.origin);
              }}
              data-testid="consent-revoke"
            >
              Revoke consent
            </Button>
            <div className="ml-auto">
              <Button ref={keepRef} variant="secondary" onClick={onKeepLocal}>
                Close
              </Button>
            </div>
          </>
        ) : (
          <div className="ml-auto flex gap-2">
            <Button
              ref={keepRef}
              variant="secondary"
              onClick={onKeepLocal}
              data-testid="consent-keep-local"
            >
              Keep local
            </Button>
            <Button
              variant="primary"
              disabled={!acknowledged}
              busy={busy}
              onClick={onAllow}
              data-testid="consent-allow"
            >
              Allow and use{' '}
              {current?.viaOllamaCloud === true ? 'this model' : (provider?.label ?? 'it')}
            </Button>
          </div>
        )
      }
    >
      {current === null ? null : (
        <>
          <section className="mt-6 rounded-card bg-bg-2 px-4 pt-3.5 pb-4">
            <h3 className="text-[13px] leading-5 font-semibold text-text">
              {consentHeading(current)}
            </h3>
            <ul className="mt-2.5 space-y-1.5" data-testid="consent-items">
              {consentItems(current).map((item) => (
                <li
                  key={item}
                  className="flex items-center gap-2.5 text-[14px] leading-[22px] text-text-2"
                >
                  <ChevronIcon aria-hidden className="size-3.5 shrink-0 text-text-3" />
                  {item}
                </li>
              ))}
            </ul>
          </section>
          <ul className="mt-5 space-y-3 text-[13px] leading-5 text-text-3">
            <li className="flex gap-2.5">
              <WarningIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                Secrets are masked before sending. Redaction is defence in depth, not a guarantee.
              </span>
            </li>
            <li className="flex gap-2.5">
              <ShieldIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
              <span>
                Consent is stored for this exact origin. Changing it asks again. Your API key is
                sent only to this origin, and a Cloud model badge stays visible while any role uses
                it.
              </span>
            </li>
          </ul>
          {review ? null : (
            <label
              htmlFor={checkId}
              className="mt-6 flex cursor-pointer items-start gap-3 text-[14px] leading-[22px] text-text"
            >
              <span className="relative mt-0.5 grid size-[18px] shrink-0 place-items-center">
                <input
                  id={checkId}
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(event) => {
                    setAcknowledged(event.target.checked);
                  }}
                  className="consent-check peer absolute inset-0 m-0 cursor-pointer appearance-none rounded-chip border border-line-2 bg-bg-0 checked:border-accent checked:bg-accent"
                  data-testid="consent-ack"
                />
                <CheckIcon
                  aria-hidden
                  strokeWidth={3}
                  className="pointer-events-none relative size-3 text-on-accent opacity-0 peer-checked:opacity-100"
                />
              </span>
              <span>
                I understand that redacted source excerpts from this project will leave this
                machine.
              </span>
            </label>
          )}
        </>
      )}
    </Dialog>
  );
}
