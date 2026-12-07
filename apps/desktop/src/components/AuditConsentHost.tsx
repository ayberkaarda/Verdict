import { useBackend } from '../app/backend';
import { useAuditConsent } from '../engine/audit-store';
import { AuditConsentDialog } from './AuditConsentDialog';

/** The app-wide dependency-audit consent dialog; every opt-in ends up here. */
export function AuditConsentHost() {
  const backend = useBackend();
  const prompt = useAuditConsent((state) => state.prompt);
  const open = useAuditConsent((state) => state.open);
  const allow = useAuditConsent((state) => state.allow);
  const close = useAuditConsent((state) => state.close);
  return (
    <AuditConsentDialog
      open={open}
      prompt={prompt}
      onAllow={(requestId) => {
        void allow(backend, requestId);
      }}
      onDecline={close}
    />
  );
}
