// Document hardening of policed contexts (SPEC §4.4, §11.2). Chromium acts on speculation rules
// (prefetch and prerender) in its own network stack: those requests never reach the route
// handlers, so a page could make the browser contact a same-site destination outside the
// OriginSet (another local port) with the site's cookies. No launch switch turns them off in the
// shipped Chromium, so they are removed before the browser sees them:
// - every fulfilled document has its `<script type="speculationrules">` start tags rewritten to
//   an inert type (`withoutSpeculationRules`), and every response loses `Speculation-Rules`;
// - an init script, run in every document before its scripts, keeps a script element from ever
//   taking the `speculationrules` type through a setter (type property, attributes, Attr nodes)
//   and reports the type as unsupported. Chromium processes speculation rules in the main frame
//   only, and not from `document.write`, fragments, imported or cloned nodes (all tested).
// Probe contexts also lose WebRTC and WebTransport, which connect outside the handlers too.

/** The inert start tag that replaces a speculation-rules script. */
export const INERT_SPECULATION_RULES_TAG =
  '<script type="text/plain" data-verdict-speculation-rules="removed">';

/**
 * `html` with every `<script>` start tag whose (first) `type` attribute is `speculationrules`
 * replaced by an inert one.
 */
export function withoutSpeculationRules(html: string): string {
  const decode = (value: string): string =>
    value
      .replace(/&#x([0-9a-f]+);?/gi, (_m: string, hex: string) =>
        String.fromCodePoint(Number.parseInt(hex, 16)),
      )
      .replace(/&#([0-9]+);?/g, (_m: string, dec: string) =>
        String.fromCodePoint(Number.parseInt(dec, 10)),
      )
      .replace(/&(amp|lt|gt|quot|apos|tab|newline);?/gi, (_m: string, name: string) => {
        const map: Record<string, string> = {
          amp: '&',
          lt: '<',
          gt: '>',
          quot: '"',
          apos: "'",
          tab: '\t',
          newline: '\n',
        };
        return map[name.toLowerCase()] ?? '';
      });
  const tag = /<script\b((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  const attribute = /([^\s"'=<>`/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  return html.replace(tag, (whole: string, attributes: string) => {
    for (const match of attributes.matchAll(attribute)) {
      if ((match[1] ?? '').toLowerCase() !== 'type') continue;
      const value = decode(match[2] ?? match[3] ?? match[4] ?? '')
        .replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, '')
        .toLowerCase();
      return value === 'speculationrules'
        ? '<script type="text/plain" data-verdict-speculation-rules="removed">'
        : whole;
    }
    return whole;
  });
}

/** The init script of a policed context; `peerNetworking: false` also removes WebRTC. */
export function documentHardeningScript(options: { readonly peerNetworking: boolean }): string {
  return `(() => {
  const PEER_OFF = ${options.peerNetworking ? 'false' : 'true'};
  const PEER_NAMES = ['RTCPeerConnection', 'webkitRTCPeerConnection', 'RTCDataChannel',
    'RTCIceTransport', 'RTCSctpTransport', 'RTCDtlsTransport', 'WebTransport'];
  const INERT = 'text/plain';
  const isRules = (value) =>
    String(value).replace(/^[\\t\\n\\f\\r ]+|[\\t\\n\\f\\r ]+$/g, '').toLowerCase() === 'speculationrules';
  const define = (target, name, descriptor) => {
    try {
      Object.defineProperty(target, name, { configurable: false, ...descriptor });
    } catch (error) {}
  };
  const harden = (w) => {
    if (!w || w.__verdictHardened) return w;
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
            value: function (type) { return isRules(type) ? false : supports.call(this, type); },
            writable: false,
          });
        }
        const typeDesc = Object.getOwnPropertyDescriptor(Script.prototype, 'type');
        if (typeDesc && typeDesc.set) {
          define(Script.prototype, 'type', {
            enumerable: typeDesc.enumerable,
            get: typeDesc.get,
            set(value) { typeDesc.set.call(this, isRules(value) ? INERT : value); },
          });
        }
      }
      const ElementProto = w.Element.prototype;
      const setAttribute = ElementProto.setAttribute;
      const attrValue = (name, value) => {
        const lower = String(name).toLowerCase();
        if (lower === 'type' && isRules(value)) return INERT;
        return value;
      };
      define(ElementProto, 'setAttribute', {
        value: function (name, value) { return setAttribute.call(this, name, attrValue(name, value)); },
        writable: false,
      });
      const setAttributeNS = ElementProto.setAttributeNS;
      define(ElementProto, 'setAttributeNS', {
        value: function (ns, name, value) {
          const local = String(name).split(':').pop();
          return setAttributeNS.call(this, ns, name, attrValue(local, value));
        },
        writable: false,
      });
      const fixAttr = (attr) => {
        if (attr && attr.nodeType === 2) {
          const fixed = attrValue(attr.localName || attr.name, attr.value);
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
            const fixed = this && this.nodeType === 2 ? attrValue(this.localName || this.name, value) : value;
            desc.set.call(this, fixed);
          },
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
