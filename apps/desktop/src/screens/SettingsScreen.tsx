import { PingScreen } from '../PingScreen';

/** Settings in Phase 1: engine diagnostics only. Providers and trust management come later. */
export function SettingsScreen({ onPingReply }: { onPingReply: (ok: boolean) => void }) {
  return (
    <div className="px-6 pt-8 pb-10">
      <div className="mx-auto max-w-[560px]">
        <PingScreen onReply={onPingReply} />
        <p className="mt-8 border-t border-line pt-5 text-small text-text-3">
          Model providers, trusted workspaces and the launch plan editor arrive with the phases that
          use them.
        </p>
      </div>
    </div>
  );
}
