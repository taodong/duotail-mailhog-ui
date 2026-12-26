import createDOMPurify from '/vendor/purify.es.mjs';
import { formatReceivedTime } from './message-summary.mjs';
import { RequestError, isObject, requestJson } from './request.mjs';

const bodyStatuses = new Set(['available', 'absent', 'unavailable']);
const sourceStatuses = new Set(['original', 'reconstructed', 'unavailable']);
const imagePrefixes = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'].map(type => `data:${type};base64,`);
const invalidResponse = 'MailHog returned an invalid message response.';

export const contentSecurityPolicy =
  "default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'";

export function messagePath(id) {
  return `/message/${encodeURIComponent(id)}`;
}

function isString(value) {
  return typeof value === 'string';
}

function validBody(body) {
  return isObject(body) && bodyStatuses.has(body.status) &&
    (body.status === 'available' ? isString(body.value) : body.value === null);
}

export function validateContent(content, id) {
  const valid = isObject(content) && content.id === id &&
    [content.subject, content.from, content.to].every(isString) &&
    (content.created === null || isString(content.created)) &&
    Array.isArray(content.headers) &&
    content.headers.every(header => isObject(header) && isString(header.name) && isString(header.value)) &&
    validBody(content.html) && validBody(content.text) &&
    isObject(content.source) && sourceStatuses.has(content.source.status) &&
    (content.source.status === 'unavailable' ? content.source.value === null : isString(content.source.value)) &&
    Array.isArray(content.inlineImages) &&
    content.inlineImages.every(image => isObject(image) && isString(image.cid) && isString(image.dataUrl) &&
      imagePrefixes.some(prefix => image.dataUrl.startsWith(prefix))) &&
    Array.isArray(content.warnings) &&
    content.warnings.every(warning => isObject(warning) && isString(warning.code) && isString(warning.message));

  if (!valid) throw new RequestError(invalidResponse);
  return content;
}

export async function fetchMessageContent(id, signal, backendIdentifier) {
  const content = await requestJson(
    `/messages/${encodeURIComponent(id)}/content`, 'Unable to load message.', signal, backendIdentifier,
  );
  return validateContent(content, id);
}

export function defaultView(content) {
  if (content.html.status === 'available') return 'html';
  if (content.text.status === 'available') return 'text';
  return 'source';
}

// HTML sanitization. A dedicated DOMPurify instance keeps these hooks away from any other use.

const purifier = createDOMPurify(window);
let activeImages = new Map();

const forbiddenTags = [
  'script', 'noscript', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'form', 'input',
  'button', 'select', 'textarea', 'option', 'base', 'meta', 'link', 'audio', 'video', 'source', 'track',
  'picture', 'svg', 'math', 'template',
];
const forbiddenAttributes = ['action', 'formaction', 'srcset', 'ping', 'background', 'poster', 'xlink:href', 'http-equiv'];

function decodeCssEscapes(css) {
  // One pass, so a decoded character is never decoded again: "\\\\" yields one literal backslash.
  return css.replace(/\\(?:(\r\n|[\n\r\f])|([0-9a-f]{1,6})[ \t\n\r\f]?|([\s\S])|$)/gi, (_, newline, hex, char) => {
    if (newline !== undefined) return '';
    if (hex !== undefined) {
      const code = parseInt(hex, 16);
      return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
        ? '\ufffd'
        : String.fromCodePoint(code);
    }
    return char ?? '';
  });
}

export function neutralizeCss(css) {
  // Decode escapes first so an escaped url( or @import cannot slip past the patterns below.
  // Then drop literal backslashes, so no live escape remains for the browser to decode, and
  // re-escape "<" so decoded text cannot close a <style> element when serialized.
  let result = decodeCssEscapes(css).replace(/\\/g, '').replace(/</g, '\\3c ');
  if (/expression\s*\(|-moz-binding/i.test(result)) return '';
  result = result.replace(/@import[^;]*;?/gi, '');
  // CSS closes an unterminated url( at the end of input, so match up to ")" or the end.
  return result.replace(/(?:-webkit-)?(?:url|image-set|image)\s*\([^)]*(?:\)|$)/gi, 'none');
}

function resolveCid(source) {
  if (!/^cid:/i.test(source)) return null;
  try {
    return activeImages.get(decodeURIComponent(source.slice(4))) ?? null;
  } catch {
    return null;
  }
}

function webUrl(href) {
  try {
    // No base URL: relative and fragment links throw and stay inert.
    const url = new URL(href);
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

purifier.addHook('afterSanitizeAttributes', node => {
  if (node.hasAttribute('style')) {
    const css = neutralizeCss(node.getAttribute('style'));
    if (css.trim()) node.setAttribute('style', css);
    else node.removeAttribute('style');
  }

  const name = node.nodeName;
  if (name === 'IMG') {
    const resolved = resolveCid((node.getAttribute('src') ?? '').trim());
    if (resolved) node.setAttribute('src', resolved);
    else node.removeAttribute('src');
  } else if (name === 'A' || name === 'AREA') {
    const href = (node.getAttribute('href') ?? '').trim();
    const url = webUrl(href);
    node.removeAttribute('href');
    node.removeAttribute('target');
    node.removeAttribute('rel');
    if (url) {
      // Without target="_blank" the site would load inside the email frame; the CSP does not prevent that.
      node.setAttribute('href', url);
      node.setAttribute('target', '_blank');
      node.setAttribute('rel', 'noopener noreferrer');
      node.setAttribute('title', url);
    } else if (/^mailto:/i.test(href)) {
      node.setAttribute('title', href);
    }
  }
});

purifier.addHook('afterSanitizeElements', node => {
  if (node.nodeName === 'STYLE') node.textContent = neutralizeCss(node.textContent);
});

export function buildHtmlDocument(html, inlineImages) {
  activeImages = new Map(inlineImages.map(image => [image.cid, image.dataUrl]));
  let root;
  try {
    root = purifier.sanitize(html, {
      WHOLE_DOCUMENT: true,
      RETURN_DOM: true,
      USE_PROFILES: { html: true },
      FORBID_TAGS: forbiddenTags,
      FORBID_ATTR: forbiddenAttributes,
    });
  } finally {
    activeImages = new Map();
  }

  const document = root.ownerDocument;
  let head = root.querySelector('head');
  if (!head) {
    head = document.createElement('head');
    root.prepend(head);
  }
  const charset = document.createElement('meta');
  charset.setAttribute('charset', 'utf-8');
  const policy = document.createElement('meta');
  policy.setAttribute('http-equiv', 'Content-Security-Policy');
  policy.setAttribute('content', contentSecurityPolicy);
  // Ask the browser not to look up link hosts before a click.
  const dnsPrefetch = document.createElement('meta');
  dnsPrefetch.setAttribute('http-equiv', 'x-dns-prefetch-control');
  dnsPrefetch.setAttribute('content', 'off');
  // The policy comes first so it applies before any email content is parsed.
  head.prepend(policy, charset, dnsPrefetch);

  return `<!DOCTYPE html>${root.outerHTML}`;
}

// Rendering. All message values are written with textContent.

const elements = {
  body: document.getElementById('message-body'),
  subject: document.getElementById('message-subject'),
  from: document.getElementById('message-from'),
  to: document.getElementById('message-to'),
  time: document.getElementById('message-time'),
  toggleHeaders: document.getElementById('toggle-headers'),
  headers: document.getElementById('message-headers'),
  warnings: document.getElementById('message-warnings'),
  tabs: {
    html: document.getElementById('tab-html'),
    text: document.getElementById('tab-text'),
    source: document.getElementById('tab-source'),
  },
  panels: {
    html: document.getElementById('panel-html'),
    text: document.getElementById('panel-text'),
    source: document.getElementById('panel-source'),
  },
};
const tabOrder = ['html', 'text', 'source'];
let current = null;
let htmlBuilt = false;

function notice(text) {
  const paragraph = document.createElement('p');
  paragraph.className = 'content-notice';
  paragraph.textContent = text;
  return paragraph;
}

function textBlock(text, className) {
  const pre = document.createElement('pre');
  pre.className = className;
  pre.textContent = text;
  return pre;
}

function bodyPanel(body, kind) {
  const label = kind === 'html' ? 'HTML' : 'plain text';
  if (body.status === 'absent') return notice(`No ${label} body available.`);
  if (body.status === 'unavailable') return notice(`${kind === 'html' ? 'HTML' : 'Plain text'} body could not be decoded.`);
  if (body.value === '') return notice(`This ${label} body is empty.`);
  return null;
}

function renderHtmlPanel() {
  const panel = elements.panels.html;
  const empty = bodyPanel(current.html, 'html');
  if (empty) {
    panel.replaceChildren(empty);
  } else {
    const frame = document.createElement('iframe');
    // Links open in a normal new tab. Scripts, same-origin access, forms and top navigation stay blocked.
    frame.setAttribute('sandbox', 'allow-popups allow-popups-to-escape-sandbox');
    frame.setAttribute('referrerpolicy', 'no-referrer');
    frame.title = 'HTML message content';
    frame.className = 'message-frame';
    frame.srcdoc = buildHtmlDocument(current.html.value, current.inlineImages);
    panel.replaceChildren(frame);
  }
  htmlBuilt = true;
}

function renderTextPanels() {
  const empty = bodyPanel(current.text, 'text');
  elements.panels.text.replaceChildren(empty ?? textBlock(current.text.value, 'message-text'));

  const { source } = current;
  if (source.status === 'unavailable') {
    elements.panels.source.replaceChildren(notice('Message source unavailable.'));
  } else {
    const label = document.createElement('p');
    label.className = 'source-label';
    label.textContent = source.status === 'reconstructed' ? 'Reconstructed source' : 'Source';
    const scroller = document.createElement('div');
    scroller.className = 'source-scroll';
    scroller.append(textBlock(source.value, 'message-source'));
    elements.panels.source.replaceChildren(label, scroller);
  }
}

export function selectTab(name, focus = false) {
  if (!current) return;
  for (const key of tabOrder) {
    const selected = key === name;
    elements.tabs[key].setAttribute('aria-selected', String(selected));
    elements.tabs[key].tabIndex = selected ? 0 : -1;
    elements.panels[key].hidden = !selected;
  }
  if (name === 'html' && !htmlBuilt) renderHtmlPanel();
  if (focus) elements.tabs[name].focus();
}

function setHeadersExpanded(expanded) {
  elements.headers.hidden = !expanded;
  elements.toggleHeaders.setAttribute('aria-expanded', String(expanded));
  elements.toggleHeaders.textContent = expanded ? 'Hide headers' : 'Show headers';
}

export function clearMessage() {
  current = null;
  htmlBuilt = false;
  elements.body.hidden = true;
  for (const panel of Object.values(elements.panels)) panel.replaceChildren();
  elements.headers.replaceChildren();
  elements.warnings.replaceChildren();
  setHeadersExpanded(false);
}

export function renderMessage(content) {
  clearMessage();
  current = content;

  elements.subject.textContent = content.subject;
  elements.from.textContent = content.from;
  elements.to.textContent = content.to;
  elements.time.textContent = formatReceivedTime(content.created);
  if (content.created && elements.time.textContent !== '(Unknown time)') {
    elements.time.dateTime = content.created;
  } else {
    elements.time.removeAttribute('datetime');
  }

  if (content.headers.length === 0) {
    const empty = document.createElement('dd');
    empty.textContent = 'No headers available.';
    elements.headers.append(empty);
  }
  for (const header of content.headers) {
    const name = document.createElement('dt');
    name.textContent = header.name;
    const value = document.createElement('dd');
    value.textContent = header.value;
    elements.headers.append(name, value);
  }

  for (const warning of content.warnings) {
    const item = document.createElement('li');
    item.textContent = warning.message;
    elements.warnings.append(item);
  }
  elements.warnings.hidden = content.warnings.length === 0;

  renderTextPanels();
  selectTab(defaultView(content));
  elements.body.hidden = false;
}

elements.toggleHeaders.addEventListener('click', () => {
  setHeadersExpanded(elements.headers.hidden);
});

for (const [name, tab] of Object.entries(elements.tabs)) {
  tab.addEventListener('click', () => selectTab(name));
  tab.addEventListener('keydown', event => {
    const index = tabOrder.indexOf(name);
    const next = {
      ArrowRight: tabOrder[(index + 1) % tabOrder.length],
      ArrowLeft: tabOrder[(index + tabOrder.length - 1) % tabOrder.length],
      Home: tabOrder[0],
      End: tabOrder[tabOrder.length - 1],
    }[event.key];
    if (!next) return;
    event.preventDefault();
    selectTab(next, true);
  });
}
