import type { DiffFile, DiffLine } from '../ui/patch-view';
import { FileIcon } from './icons';

const LINE_CLASS: Record<DiffLine['kind'], string> = {
  context: 'text-text-2',
  add: 'bg-passed/9 text-text',
  del: 'bg-failed/9 text-text',
  note: 'text-text-3 italic',
};

const SIGN: Record<DiffLine['kind'], string> = { context: ' ', add: '+', del: '-', note: ' ' };

const SIGN_CLASS: Record<DiffLine['kind'], string> = {
  context: 'text-text-3',
  add: 'text-passed',
  del: 'text-failed',
  note: 'text-text-3',
};

/** A unified diff: one block per file, hunk headers, old/new line numbers and ± tints. */
export function DiffView({
  files,
  fileNotes,
}: {
  files: readonly DiffFile[];
  /** Per-file critic result, shown next to the file name. */
  fileNotes?: ReadonlyMap<string, { text: string; tone: 'passed' | 'failed' }>;
}) {
  return (
    <div className="flex flex-col gap-3" data-testid="diff-view">
      {files.map((file) => {
        const note = fileNotes?.get(file.path);
        return (
          <section
            key={file.path}
            aria-label={`Changes to ${file.path}`}
            className="overflow-hidden rounded-card border border-line bg-bg-0"
          >
            <header className="flex items-center gap-2 border-b border-line bg-bg-2 px-3 py-2">
              <FileIcon aria-hidden className="size-3.5 shrink-0 text-text-3" />
              <span className="min-w-0 truncate font-mono text-mono text-text">{file.path}</span>
              {note === undefined ? null : (
                <span
                  className={`ml-auto shrink-0 text-small ${note.tone === 'passed' ? 'text-passed' : 'text-failed'}`}
                >
                  {note.text}
                </span>
              )}
            </header>
            <div className="overflow-x-auto">
              <table className="w-full border-collapse font-mono text-mono">
                <tbody>
                  {file.hunks.map((hunk) => [
                    <tr key={`${hunk.header}-h`} className="bg-accent/5">
                      <td colSpan={4} className="px-3 py-1 text-accent/90">
                        {hunk.header}
                      </td>
                    </tr>,
                    ...hunk.lines.map((line, index) => (
                      <tr
                        // Lines have no identity beyond their position in the hunk.
                        key={`${hunk.header}-${String(index)}`}
                        className={LINE_CLASS[line.kind]}
                      >
                        <td className="w-10 pr-2 pl-3 text-right text-text-3 select-none tabular-nums">
                          {line.oldLine === null ? '' : String(line.oldLine)}
                        </td>
                        <td className="w-10 pr-2 text-right text-text-3 select-none tabular-nums">
                          {line.newLine === null ? '' : String(line.newLine)}
                        </td>
                        <td className={`w-5 text-center select-none ${SIGN_CLASS[line.kind]}`}>
                          {SIGN[line.kind]}
                        </td>
                        <td className="pr-4 whitespace-pre">{line.text}</td>
                      </tr>
                    )),
                  ])}
                </tbody>
              </table>
            </div>
          </section>
        );
      })}
    </div>
  );
}
