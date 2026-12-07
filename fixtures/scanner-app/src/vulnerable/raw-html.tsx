export function Preview({ content }: { content: string }) {
  return <div dangerouslySetInnerHTML={{ __html: content }} />;
}
