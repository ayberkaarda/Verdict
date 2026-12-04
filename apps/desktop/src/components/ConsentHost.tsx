import { useProviders } from '../engine/providers-store';
import { CloudConsentDialog } from './CloudConsentDialog';

/** The app-wide cloud consent prompt: any screen that triggers a gated request ends up here. */
export function ConsentHost() {
  const prompt = useProviders((state) => state.consentPrompt);
  const granting = useProviders((state) => state.granting);
  const profile = useProviders((state) =>
    prompt === null ? undefined : state.profiles.find((entry) => entry.id === prompt.profileId),
  );
  const grant = useProviders((state) => state.grantConsent);
  const close = useProviders((state) => state.closeConsent);
  const revoke = useProviders((state) => state.revokeConsent);
  return (
    <CloudConsentDialog
      prompt={prompt}
      profile={profile}
      busy={granting}
      onAllow={() => {
        void grant();
      }}
      onKeepLocal={close}
      onRevoke={(origin) => {
        void revoke(origin);
      }}
    />
  );
}
