export const staticHtml = () => <div dangerouslySetInnerHTML={{ __html: '<b>Preview</b>' }} />;
export const sanitizedHtml = (html) => <div dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(html) }} />;
