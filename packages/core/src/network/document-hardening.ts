// Document hardening of policed contexts (SPEC §4.4, §11.2). Chromium acts on speculation rules
// (prefetch and prerender) in its own network stack: those requests never reach the route
// handlers, so a page could make the browser contact a same-site destination outside the
// OriginSet (another local port) with the site's cookies. No launch switch turns them off in the
// shipped Chromium, so they are removed before the browser sees them:
// - every fulfilled document has its `<script type="speculationrules">` start tags rewritten to
//   an inert type (`withoutSpeculationRules`), and every response loses `Speculation-Rules`;
// - an init script, run in every document before its scripts, keeps a script element from ever
//   taking the `speculationrules` type (type property, attribute and Attr setters, insertion of
//   parsed fragments, `document.write`), converting every page value to text once, and reports
//   the type as unsupported.
// Probe contexts also lose WebRTC and WebTransport, which connect outside the handlers too.

/** The inert start tag that replaces a speculation-rules script. */
export const INERT_SPECULATION_RULES_TAG =
  '<script type="text/plain" data-verdict-speculation-rules="removed">';

const ASCII_WHITESPACE = new Set(['\t', '\n', '\f', '\r', ' ']);
/** Elements whose content the tokenizer reads as text up to their end tag. */
const RAW_TEXT_ELEMENTS = new Set([
  'style',
  'textarea',
  'title',
  'xmp',
  'iframe',
  'noembed',
  'noframes',
  'noscript',
]);

/** A numeric character reference as the HTML parser decodes it (never throws). */
function numericReference(code: number): string {
  if (!Number.isFinite(code) || code === 0 || code > 0x10ffff) return '�';
  if (code >= 0xd800 && code <= 0xdfff) return '�';
  return String.fromCodePoint(code);
}

/**
 * The character references of an attribute value as far as they matter for the `type` check:
 * numeric references (decimal and hex, with or without `;`, out-of-range values as U+FFFD) and
 * the whitespace references `&Tab;` and `&NewLine;`. Other named references stay as written: none
 * of them stands for an ASCII letter, so the value then never equals `speculationrules`.
 */
function decodeAttribute(value: string): string {
  return value.replace(
    /&(?:#[xX]([0-9a-fA-F]+);?|#([0-9]+);?|(Tab|NewLine);)/g,
    (_match: string, hex?: string, dec?: string, name?: string) => {
      if (name === 'Tab') return '\t';
      if (name === 'NewLine') return '\n';
      const digits = hex ?? dec ?? '';
      // Long digit runs are out of range however they continue.
      if (digits.replace(/^0+/, '').length > 8) return '�';
      return numericReference(Number.parseInt(digits, hex === undefined ? 10 : 16));
    },
  );
}

function isRulesType(value: string): boolean {
  let start = 0;
  let end = value.length;
  while (start < end && ASCII_WHITESPACE.has(value.charAt(start))) start += 1;
  while (end > start && ASCII_WHITESPACE.has(value.charAt(end - 1))) end -= 1;
  return value.slice(start, end).toLowerCase() === 'speculationrules';
}

interface StartTag {
  readonly name: string;
  /** Index after the tag's `>` (or the end of the input). */
  readonly end: number;
  /** The first value of each attribute name, decoded. */
  readonly attributes: ReadonlyMap<string, string>;
}

function isAsciiAlpha(char: string): boolean {
  return /^[A-Za-z]$/.test(char);
}

/** Reads a start tag whose `<` is at `start` (the HTML tokenizer's tag and attribute states). */
function readStartTag(html: string, start: number): StartTag {
  let i = start + 1;
  let name = '';
  while (i < html.length) {
    const char = html.charAt(i);
    if (ASCII_WHITESPACE.has(char) || char === '/' || char === '>') break;
    name += char.toLowerCase();
    i += 1;
  }
  const attributes = new Map<string, string>();
  for (;;) {
    while (i < html.length && (ASCII_WHITESPACE.has(html.charAt(i)) || html.charAt(i) === '/')) {
      i += 1;
    }
    if (i >= html.length) return { name, end: html.length, attributes };
    if (html.charAt(i) === '>') return { name, end: i + 1, attributes };
    let attribute = html.charAt(i).toLowerCase();
    i += 1;
    while (i < html.length) {
      const char = html.charAt(i);
      if (ASCII_WHITESPACE.has(char) || char === '/' || char === '>' || char === '=') break;
      attribute += char.toLowerCase();
      i += 1;
    }
    while (i < html.length && ASCII_WHITESPACE.has(html.charAt(i))) i += 1;
    let value = '';
    if (html.charAt(i) === '=') {
      i += 1;
      while (i < html.length && ASCII_WHITESPACE.has(html.charAt(i))) i += 1;
      const quote = html.charAt(i);
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, i + 1);
        const stop = close === -1 ? html.length : close;
        value = html.slice(i + 1, stop);
        i = close === -1 ? html.length : close + 1;
      } else {
        const from = i;
        while (i < html.length && !ASCII_WHITESPACE.has(html.charAt(i)) && html.charAt(i) !== '>') {
          i += 1;
        }
        value = html.slice(from, i);
      }
    }
    if (!attributes.has(attribute)) attributes.set(attribute, decodeAttribute(value));
  }
}

/** `true` when `html` has the end tag of `name` at `at` (`</name` then whitespace, `/` or `>`). */
function endTagAt(html: string, at: number, name: string): boolean {
  if (html.charAt(at) !== '<' || html.charAt(at + 1) !== '/') return false;
  if (html.slice(at + 2, at + 2 + name.length).toLowerCase() !== name) return false;
  const next = html.charAt(at + 2 + name.length);
  return next === '' || ASCII_WHITESPACE.has(next) || next === '/' || next === '>';
}

function startTagAt(html: string, at: number, name: string): boolean {
  if (html.charAt(at) !== '<') return false;
  if (html.slice(at + 1, at + 1 + name.length).toLowerCase() !== name) return false;
  const next = html.charAt(at + 1 + name.length);
  return next === '' || ASCII_WHITESPACE.has(next) || next === '/' || next === '>';
}

/** Index of the `</script` that ends script data starting at `from` (script data states). */
function scriptDataEnd(html: string, from: number): number {
  let state: 'data' | 'escaped' | 'double' = 'data';
  let i = from;
  while (i < html.length) {
    if (state === 'data') {
      const next = html.indexOf('<', i);
      if (next === -1) return html.length;
      if (endTagAt(html, next, 'script')) return next;
      if (html.startsWith('<!--', next)) {
        state = 'escaped';
        i = next + 4;
      } else i = next + 1;
      continue;
    }
    if (html.startsWith('-->', i)) {
      state = 'data';
      i += 3;
      continue;
    }
    if (state === 'escaped') {
      if (endTagAt(html, i, 'script')) return i;
      if (startTagAt(html, i, 'script')) {
        state = 'double';
        i += 7;
        continue;
      }
    } else if (endTagAt(html, i, 'script')) {
      state = 'escaped';
      i += 8;
      continue;
    }
    i += 1;
  }
  return html.length;
}

/** Index after the text content of a raw-text element `name` that starts at `from`. */
function rawTextEnd(html: string, from: number, name: string): number {
  let i = from;
  for (;;) {
    const next = html.indexOf('<', i);
    if (next === -1) return html.length;
    if (endTagAt(html, next, name)) return next;
    i = next + 1;
  }
}

/**
 * `html` with every actual `<script>` start tag whose first `type` attribute is
 * `speculationrules` replaced by {@link INERT_SPECULATION_RULES_TAG}; every other character is
 * kept. It follows the HTML tokenizer: comments, doctypes, the text of scripts, `<style>`,
 * `<textarea>`, `<title>` and the other raw-text elements, the content of `<template>` and
 * everything after `<plaintext>` are never rewritten.
 */
export function withoutSpeculationRules(html: string): string {
  let out = '';
  let copied = 0;
  let template = 0;
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    const next = html.charAt(lt + 1);
    if (html.startsWith('<!--', lt)) {
      const close = html.indexOf('-->', lt + 4);
      i = close === -1 ? html.length : close + 3;
      continue;
    }
    if (next === '!' || next === '?') {
      const close = html.indexOf('>', lt + 2);
      i = close === -1 ? html.length : close + 1;
      continue;
    }
    if (next === '/') {
      const tag = readStartTag(html, lt + 1);
      if (tag.name === 'template' && template > 0) template -= 1;
      i = tag.end;
      continue;
    }
    if (!isAsciiAlpha(next)) {
      i = lt + 1;
      continue;
    }
    const tag = readStartTag(html, lt);
    i = tag.end;
    if (tag.name === 'template') {
      template += 1;
      continue;
    }
    if (tag.name === 'plaintext') break;
    if (tag.name === 'script') {
      if (template === 0 && isRulesType(tag.attributes.get('type') ?? '')) {
        out += html.slice(copied, lt) + INERT_SPECULATION_RULES_TAG;
        copied = tag.end;
      }
      i = scriptDataEnd(html, tag.end);
      continue;
    }
    if (RAW_TEXT_ELEMENTS.has(tag.name)) i = rawTextEnd(html, tag.end, tag.name);
  }
  return copied === 0 ? html : out + html.slice(copied);
}

// ---------------------------------------------------------------------------------------------
// Document bodies

/** Encodings in which ASCII bytes always stand for ASCII characters (WHATWG: all but these). */
const NON_ASCII_COMPATIBLE = new Set(['utf-16le', 'utf-16be', 'iso-2022-jp']);

function canonicalEncoding(label: string | undefined): string | null {
  if (label === undefined || label.trim() === '') return null;
  try {
    return new TextDecoder(label.trim().toLowerCase()).encoding;
  } catch {
    return null;
  }
}

function charsetOf(contentType: string | undefined): string | undefined {
  const match = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(contentType ?? '');
  return match?.[1];
}

/** The `<meta>` charset in the first 1024 bytes (a simplified prescan). */
function metaCharset(head: string): string | undefined {
  const direct = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([^\s"'/>;]+)/i.exec(head);
  if (direct?.[1] !== undefined) return direct[1];
  return undefined;
}

/**
 * The encoding the browser decodes a document with: BOM first, then the `Content-Type` charset,
 * then the `<meta>` prescan (where a UTF-16 label means UTF-8), else windows-1252.
 */
export function documentEncoding(body: Buffer, contentType: string | undefined): string {
  if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) return 'utf-8';
  if (body[0] === 0xff && body[1] === 0xfe) return 'utf-16le';
  if (body[0] === 0xfe && body[1] === 0xff) return 'utf-16be';
  const header = canonicalEncoding(charsetOf(contentType));
  if (header !== null) return header;
  const meta = canonicalEncoding(metaCharset(body.subarray(0, 1024).toString('latin1')));
  if (meta !== null) return meta.startsWith('utf-16') ? 'utf-8' : meta;
  return 'windows-1252';
}

export type HardenedDocument =
  | { readonly kind: 'unchanged' }
  | {
      readonly kind: 'rewritten';
      readonly body: Buffer;
      /** A replacement `Content-Type` when the document had to be re-encoded (as UTF-8). */
      readonly contentType?: string;
    };

/**
 * Removes speculation rules from a decoded (not content-encoded) document body. In an
 * ASCII-compatible encoding only the bytes of the rewritten start tags change; a UTF-16 or
 * ISO-2022-JP document is decoded, and re-served as UTF-8 only when something was rewritten.
 */
export function hardenDocumentBody(
  body: Buffer,
  contentType: string | undefined,
): HardenedDocument {
  const encoding = documentEncoding(body, contentType);
  if (!NON_ASCII_COMPATIBLE.has(encoding)) {
    // Latin-1 maps every byte to one character, so offsets and untouched bytes are preserved.
    const text = body.toString('latin1');
    const safe = withoutSpeculationRules(text);
    return safe === text
      ? { kind: 'unchanged' }
      : { kind: 'rewritten', body: Buffer.from(safe, 'latin1') };
  }
  const text = new TextDecoder(encoding).decode(body);
  const safe = withoutSpeculationRules(text);
  if (safe === text) return { kind: 'unchanged' };
  const type = (contentType ?? 'text/html').split(';')[0]?.trim() ?? 'text/html';
  return {
    kind: 'rewritten',
    body: Buffer.from(safe, 'utf8'),
    contentType: `${type === '' ? 'text/html' : type}; charset=utf-8`,
  };
}

/** The tokenizer as page code (for `document.write`), built from the functions above. */
function pageRewriterSource(): string {
  return [
    `const ASCII_WHITESPACE = new Set(${JSON.stringify([...ASCII_WHITESPACE])});`,
    `const RAW_TEXT_ELEMENTS = new Set(${JSON.stringify([...RAW_TEXT_ELEMENTS])});`,
    `const INERT_SPECULATION_RULES_TAG = ${JSON.stringify(INERT_SPECULATION_RULES_TAG)};`,
    ...[
      numericReference,
      decodeAttribute,
      isRulesType,
      isAsciiAlpha,
      readStartTag,
      endTagAt,
      startTagAt,
      scriptDataEnd,
      rawTextEnd,
      withoutSpeculationRules,
    ].map((fn) => fn.toString()),
  ].join('\n');
}

/**
 * The part of `text` that `document.write` may pass on now and the trailing unfinished tag it
 * keeps for the next call (the parser could not tokenize it yet either).
 */
export function splitWritable(text: string): { readonly now: string; readonly later: string } {
  const lt = text.lastIndexOf('<');
  if (lt === -1 || text.includes('>', lt)) return { now: text, later: '' };
  const next = text.charAt(lt + 1);
  if (next !== '' && next !== '/' && next !== '!' && !/^[A-Za-z]$/.test(next)) {
    return { now: text, later: '' };
  }
  return { now: text.slice(0, lt), later: text.slice(lt) };
}

/** The init script of a policed context; `peerNetworking: false` also removes WebRTC. */
export function documentHardeningScript(options: { readonly peerNetworking: boolean }): string {
  return `(() => {
  const rewrite = (() => {
    ${pageRewriterSource()}
    return withoutSpeculationRules;
  })();
  const splitWritable = ${splitWritable.toString()};
  const PEER_OFF = ${options.peerNetworking ? 'false' : 'true'};
  const PEER_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
    'RTCIceTransport', 'RTCSctpTransport', 'RTCDtlsTransport', 'WebTransport'];
  const INERT = 'text/plain';
  // Every page value is converted to text once (as the native setter would: a template literal
  // throws on a Symbol like DOMString conversion); the checked text is what reaches the setter.
  const toText = (value) => \`\${value}\`;
  const isRules = (text) =>
    text.replace(/^[\\t\\n\\f\\r ]+|[\\t\\n\\f\\r ]+$/g, '').toLowerCase() === 'speculationrules';
  const define = (target, name, descriptor) => {
    try {
      Object.defineProperty(target, name, { configurable: false, ...descriptor });
    } catch (error) {}
  };
  const harden = (w) => {
    try {
      // A cross-origin window throws on any property but its few cross-origin ones.
      if (!w || w.__verdictHardened) return w;
    } catch (error) {
      return w;
    }
    try {
      define(w, '__verdictHardened', { value: true });
      if (PEER_OFF) {
        for (const name of PEER_NAMES) define(w, name, { value: undefined, writable: false });
      }
      const Script = w.HTMLScriptElement;
      if (Script) {
        const supports = Script.supports;
        if (typeof supports === 'function') {
          define(Script, 'supports', {
            value: function (type) {
              if (arguments.length < 1) return supports.call(this);
              const text = toText(type);
              return isRules(text) ? false : supports.call(this, text);
            },
            writable: false,
          });
        }
        const typeDesc = Object.getOwnPropertyDescriptor(Script.prototype, 'type');
        if (typeDesc && typeDesc.set) {
          define(Script.prototype, 'type', {
            enumerable: typeDesc.enumerable,
            get: typeDesc.get,
            set(value) {
              const text = toText(value);
              typeDesc.set.call(this, isRules(text) ? INERT : text);
            },
          });
        }
      }
      const ElementProto = w.Element.prototype;
      const setAttribute = ElementProto.setAttribute;
      /** \`name\` and \`value\` are text already. */
      const attrValue = (name, value) =>
        name.toLowerCase() === 'type' && isRules(value) ? INERT : value;
      define(ElementProto, 'setAttribute', {
        value: function (name, value) {
          if (arguments.length < 2) return setAttribute.apply(this, arguments);
          const nameText = toText(name);
          return setAttribute.call(this, nameText, attrValue(nameText, toText(value)));
        },
        writable: false,
      });
      const setAttributeNS = ElementProto.setAttributeNS;
      define(ElementProto, 'setAttributeNS', {
        value: function (ns, name, value) {
          if (arguments.length < 3) return setAttributeNS.apply(this, arguments);
          const nameText = toText(name);
          const local = nameText.split(':').pop();
          return setAttributeNS.call(this, ns, nameText, attrValue(local, toText(value)));
        },
        writable: false,
      });
      const fixAttr = (attr) => {
        if (attr && attr.nodeType === 2) {
          const fixed = attrValue(toText(attr.localName || attr.name), toText(attr.value));
          if (fixed !== attr.value) attr.value = fixed;
        }
        return attr;
      };
      for (const [proto, names] of [
        [ElementProto, ['setAttributeNode', 'setAttributeNodeNS']],
        [w.NamedNodeMap && w.NamedNodeMap.prototype, ['setNamedItem', 'setNamedItemNS']],
      ]) {
        if (!proto) continue;
        for (const name of names) {
          const original = proto[name];
          if (typeof original !== 'function') continue;
          define(proto, name, {
            value: function (attr) { return original.call(this, fixAttr(attr)); },
            writable: false,
          });
        }
      }
      const AttrProto = w.Attr && w.Attr.prototype;
      const NodeProto = w.Node.prototype;
      for (const [proto, name] of [[AttrProto, 'value'], [NodeProto, 'nodeValue'], [NodeProto, 'textContent']]) {
        const desc = proto && Object.getOwnPropertyDescriptor(proto, name);
        if (!desc || !desc.set) continue;
        define(proto, name, {
          enumerable: desc.enumerable,
          get: desc.get,
          set(value) {
            if (!this || this.nodeType !== 2) return desc.set.call(this, value);
            const text = value === null && name !== 'value' ? null : toText(value);
            const fixed = text === null ? null : attrValue(toText(this.localName || this.name), text);
            desc.set.call(this, fixed);
          },
        });
      }
      // Scripts parsed into fragments (\`createContextualFragment\`) run when inserted.
      const neutralise = (node) => {
        if (!node || typeof node !== 'object') return;
        let type;
        try { type = node.nodeType; } catch (error) { return; }
        if (type !== 1 && type !== 11) return;
        const scripts = [];
        if (type === 1 && String(node.localName) === 'script') scripts.push(node);
        if (typeof node.querySelectorAll === 'function') scripts.push(...node.querySelectorAll('script'));
        for (const script of scripts) {
          const current = script.getAttribute('type');
          if (current !== null && isRules(current)) setAttribute.call(script, 'type', INERT);
        }
      };
      const INSERTERS = ['appendChild', 'insertBefore', 'replaceChild', 'append', 'prepend', 'before',
        'after', 'replaceWith', 'replaceChildren', 'insertAdjacentElement', 'moveBefore'];
      for (const proto of [NodeProto, ElementProto, w.Document && w.Document.prototype,
        w.DocumentFragment && w.DocumentFragment.prototype, w.CharacterData && w.CharacterData.prototype]) {
        if (!proto) continue;
        for (const name of INSERTERS) {
          if (!Object.prototype.hasOwnProperty.call(proto, name)) continue;
          const original = proto[name];
          if (typeof original !== 'function') continue;
          define(proto, name, {
            value: function (...args) {
              for (const arg of args) neutralise(arg);
              return original.apply(this, args);
            },
            writable: false,
          });
        }
      }
      // document.write feeds the parser: rewrite what it passes on, and keep an unfinished
      // trailing tag for the next call (or close()), as the parser itself would wait for it.
      const DocProto = w.Document && w.Document.prototype;
      if (DocProto) {
        const pending = new WeakMap();
        const write = DocProto.write;
        const writeln = DocProto.writeln;
        const close = DocProto.close;
        const feed = (doc, text, native) => {
          const parts = splitWritable((pending.get(doc) || '') + text);
          pending.set(doc, parts.later);
          return native.call(doc, rewrite(parts.now));
        };
        define(DocProto, 'write', {
          value: function (...args) { return feed(this, args.map(toText).join(''), write); },
          writable: false,
        });
        define(DocProto, 'writeln', {
          value: function (...args) { return feed(this, args.map(toText).join(''), writeln); },
          writable: false,
        });
        define(DocProto, 'close', {
          value: function () {
            const rest = pending.get(this) || '';
            pending.delete(this);
            if (rest !== '') write.call(this, rewrite(rest));
            return close.call(this);
          },
          writable: false,
        });
      }
      for (const type of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement']) {
        const proto = w[type] && w[type].prototype;
        if (!proto) continue;
        for (const prop of ['contentWindow', 'contentDocument']) {
          const desc = Object.getOwnPropertyDescriptor(proto, prop);
          if (!desc || !desc.get) continue;
          const get = desc.get;
          define(proto, prop, {
            enumerable: desc.enumerable,
            get() {
              const value = get.call(this);
              if (value) harden(prop === 'contentDocument' ? value.defaultView : value);
              return value;
            },
          });
        }
      }
      const open = w.open;
      if (typeof open === 'function') {
        define(w, 'open', { value: function (...args) { return harden(open.apply(this, args)); }, writable: false });
      }
    } catch (error) {}
    return w;
  };
  harden(window);
})();`;
}
