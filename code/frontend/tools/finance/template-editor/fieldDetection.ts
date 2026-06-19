// Detect [Field Name] patterns in mammoth-rendered HTML and convert them to
// atomic <span class="docx-field" data-field-id=...> nodes.

import type { DetectedField, FieldType } from './types';

// One bracketed name per match. Reject newlines, nested brackets, and
// over-long content so malformed patterns are silently ignored.
const FIELD_REGEX = /\[([^\[\]\n]{1,80})\]/g;

const HUMAN_LABEL: Record<FieldType, string> = {
  signature:   'Signature',
  initials:    'Initials',
  full_name:   'Full Name',
  date_signed: 'Date Signed',
  textbox:     'Textbox',
  checkmark:   'Checkmark',
};

export function humanLabelFor(type: FieldType): string {
  return HUMAN_LABEL[type];
}

// Heuristic: pick a sensible field type from the human-readable name.
// Order matters — more-specific patterns first.
export function inferFieldType(name: string): FieldType {
  const n = name.toLowerCase().trim();
  if (/\b(signature|sign here|sign below|signed by)\b/.test(n)) return 'signature';
  if (/\b(initial|init|initials)\b/.test(n)) return 'initials';
  if (/\b(date|dated|date signed|signing date|effective date|start date|end date)\b/.test(n)) return 'date_signed';
  if (/\b(name|full name|legal name|candidate)\b/.test(n)) return 'full_name';
  if (/\b(check|checkbox|yes\/no|agree|accept|consent)\b/.test(n)) return 'checkmark';
  return 'textbox';
}

// Walk an HTML fragment's text nodes and replace every `[name]` match with an
// atomic <span class="docx-field"> element. Returns the modified HTML and the
// list of detected fields so the editor sidebar can render them.
export function extractFieldsFromHtml(rawHtml: string): { html: string; fields: DetectedField[] } {
  const tmp = document.createElement('div');
  tmp.innerHTML = rawHtml;

  const fields: DetectedField[] = [];
  walkTextNodes(tmp, (textNode) => {
    const text = textNode.nodeValue ?? '';
    if (!text || !text.includes('[')) return;
    FIELD_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    const replacements: { start: number; end: number; name: string; id: string }[] = [];
    while ((match = FIELD_REGEX.exec(text)) !== null) {
      const name = match[1].trim();
      if (!name) continue;
      const id = makeId();
      replacements.push({ start: match.index, end: match.index + match[0].length, name, id });
    }
    if (replacements.length === 0) return;

    const frag = document.createDocumentFragment();
    for (const r of replacements) {
      if (r.start > lastIndex) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex, r.start)));
      }
      const fieldType = inferFieldType(r.name);
      const span = document.createElement('span');
      span.className = 'docx-field';
      span.setAttribute('contenteditable', 'false');
      span.dataset.fieldId = r.id;
      span.dataset.fieldName = r.name;
      span.dataset.fieldType = fieldType;
      span.textContent = r.name;
      frag.appendChild(span);
      fields.push({ id: r.id, name: r.name, fieldType });
      lastIndex = r.end;
    }
    if (lastIndex < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
    textNode.parentNode?.replaceChild(frag, textNode);
  });

  return { html: tmp.innerHTML, fields };
}

// Re-derive the live field list from a contenteditable DOM. Useful after the
// user adds/removes spans interactively. Order = document order.
export function readFieldsFromDom(root: HTMLElement): DetectedField[] {
  const out: DetectedField[] = [];
  for (const el of Array.from(root.querySelectorAll<HTMLSpanElement>('.docx-field'))) {
    const id = el.dataset.fieldId;
    const name = el.dataset.fieldName ?? el.textContent ?? '';
    const fieldType = (el.dataset.fieldType as FieldType) || inferFieldType(name);
    if (!id) continue;
    out.push({ id, name, fieldType });
  }
  return out;
}

// Build the HTML used for the print pass.
//
// By the time this runs (after applyFieldValues), spans for fields the sender
// filled in have already been replaced with plain text nodes. Any spans still
// present here are placeholders the sender left blank — we replace them with
// their field name as plain text so the document still reads coherently rather
// than carrying a styled chip into the PDF. No `[data-field-id]` survives
// serialization, so renderToPdf returns an empty `fieldPositions` list and
// no `sign_fields` rows are pre-inserted; recipient action fields are added
// later in EnvelopePrepare.
//
// Invariant: TemplateFill enforces all-required, so inside the
// applyFieldValues → serializeFinalHtml path no span ever survives. The only
// way to reach this with leftover spans is the `fields.length === 0` branch
// in TemplateEditor.handleSend — which by definition has no spans. So in
// normal flow the loop body is unreachable; it's a defensive fallback.
export function serializeFinalHtml(root: HTMLElement): string {
  const clone = root.cloneNode(true) as HTMLElement;
  for (const el of Array.from(clone.querySelectorAll<HTMLSpanElement>('.docx-field'))) {
    const name = el.dataset.fieldName ?? el.textContent ?? 'Field';
    const textNode = document.createTextNode(name);
    el.parentNode?.replaceChild(textNode, el);
  }
  return clone.innerHTML;
}

// Substitute every detected field span with the value the sender entered.
// Used by TemplateFill before handing off to renderToPdf. Operates on a cloned
// DOM so the editor's working copy isn't mutated.
export function applyFieldValues(rootHtml: string, values: Record<string, string>): string {
  const tmp = document.createElement('div');
  tmp.innerHTML = rootHtml;
  for (const el of Array.from(tmp.querySelectorAll<HTMLSpanElement>('.docx-field'))) {
    const id = el.dataset.fieldId ?? '';
    const v = values[id];
    if (v === undefined || v === null || v === '') continue;
    const textNode = document.createTextNode(v);
    el.parentNode?.replaceChild(textNode, el);
  }
  return tmp.innerHTML;
}

// Backspace inside contenteditable doesn't always remove a span as a unit
// because user-select:all has spotty cross-browser behaviour for editable spans.
// This helper is wired to the keydown handler so a single backspace at the
// caret position immediately after a .docx-field deletes the span.
export function handleBackspaceAtField(e: KeyboardEvent, root: HTMLElement): boolean {
  if (e.key !== 'Backspace') return false;
  const sel = window.getSelection();
  if (!sel || sel.rangeCount === 0 || !sel.isCollapsed) return false;
  const range = sel.getRangeAt(0);
  let prev: Node | null = null;
  if (range.startContainer.nodeType === Node.TEXT_NODE && range.startOffset === 0) {
    prev = range.startContainer.previousSibling;
  } else if (range.startContainer === root && range.startOffset > 0) {
    prev = root.childNodes[range.startOffset - 1];
  }
  if (prev && (prev as HTMLElement).classList?.contains('docx-field')) {
    e.preventDefault();
    prev.parentNode?.removeChild(prev);
    return true;
  }
  return false;
}

// ── helpers ──

function walkTextNodes(node: Node, visit: (n: Text) => void): void {
  if (node.nodeType === Node.TEXT_NODE) {
    visit(node as Text);
    return;
  }
  // Skip already-converted field spans so we don't double-process.
  if (node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).classList?.contains('docx-field')) {
    return;
  }
  // Snapshot children since we'll be mutating during traversal.
  const children = Array.from(node.childNodes);
  for (const child of children) walkTextNodes(child, visit);
}

function makeId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return 'fld_' + crypto.randomUUID();
  }
  return 'fld_' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}
