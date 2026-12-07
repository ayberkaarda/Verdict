/** Untrusted registry identifiers become part of a structural scanner rule id. */
export function validAdvisoryId(id: string): boolean {
  return (
    id.length <= 100 &&
    /^(?:GHSA(?:-[a-z0-9]{4}){3}|CVE-[0-9]{4}-[0-9]{4,}|[0-9]+)(?![\s\S])/i.test(id)
  );
}
