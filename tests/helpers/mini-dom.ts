import type { ReactNode } from 'react';

/** Where the test says elements are, by selector; nothing is laid out here. */
let tops: Record<string, number> = {};

/** As much of the DOM as React needs to mount, update and remove elements, for behaviour a static render cannot show. */
class MiniNode {
  childNodes: MiniNode[] = [];
  parentNode: MiniNode | null = null;
  attributes = new Map<string, string>();
  style: Record<string, unknown> = { setProperty() {}, removeProperty() {} };
  namespaceURI = 'http://www.w3.org/1999/xhtml';
  ownerDocument: unknown;
  nodeValue: string | null = null;
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  constructor(readonly nodeType: number, readonly nodeName: string) {}
  get tagName() { return this.nodeName; }
  get firstChild(): MiniNode | null { return this.childNodes[0] ?? null; }
  get lastChild(): MiniNode | null { return this.childNodes.at(-1) ?? null; }
  get nextSibling(): MiniNode | null { return this.parentNode?.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null; }
  get data() { return this.nodeValue; }
  set data(value) { this.nodeValue = value; }
  get textContent(): string { return this.nodeType === 3 ? this.nodeValue ?? '' : this.childNodes.map(child => child.textContent).join(''); }
  set textContent(value: string) { this.childNodes = []; if (value) this.appendChild(Object.assign(new MiniNode(3, '#text'), { nodeValue: value })); }
  appendChild(child: MiniNode) { return this.insertBefore(child, null); }
  insertBefore(child: MiniNode, before: MiniNode | null) {
    child.parentNode?.removeChild(child);
    this.childNodes.splice(before ? this.childNodes.indexOf(before) : this.childNodes.length, 0, child);
    child.parentNode = this;
    return child;
  }
  removeChild(child: MiniNode) { this.childNodes = this.childNodes.filter(item => item !== child); child.parentNode = null; return child; }
  contains(node: MiniNode | null): boolean { for (let at = node; at; at = at.parentNode) if (at === this) return true; return false; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  removeAttribute(name: string) { this.attributes.delete(name); }
  addEventListener() {}
  removeEventListener() {}
  /** Of a select, as React chooses its value. */
  get options(): MiniNode[] { return this.childNodes.flatMap(child => child.nodeName === 'OPTION' ? [child] : child.options); }
  getBoundingClientRect() { const top = Object.entries(tops).find(([selector]) => this.matches(selector))?.[1] ?? 0; return { top, bottom: top, left: 0, right: 0, width: 0, height: 0 }; }
  /** Classes alone (`.a.b`); any other selector finds nothing. */
  matches(selector: string): boolean { return /^(\.[\w-]+)+$/.test(selector) && selector.slice(1).split('.').every(name => this.attributes.get('class')?.split(' ').includes(name)); }
  querySelector(selector: string): MiniNode | null {
    for (const child of this.childNodes) { const found = child.matches(selector) ? child : child.querySelector(selector); if (found) return found; }
    return null;
  }
  querySelectorAll() { return []; }
  focus() {}
  showModal() {}
  close() {}
}

/** What React gave an element: its attributes, value and handlers. */
export type ElementProps = Record<string, any>;
const propsOf = (node: MiniNode) => Object.entries(node).find(([name]) => name.startsWith('__reactProps$'))?.[1] as ElementProps | undefined;

/**
 * Mounts elements with the real React client on such a DOM. The globals it sets are never taken back, so a test file
 * using it runs in a process of its own (node:test gives every file one).
 */
export async function mountRoot() {
  const document = Object.assign(new MiniNode(9, '#document'), {
    createElement: (name: string) => Object.assign(new MiniNode(1, name.toUpperCase()), { ownerDocument: document }),
    createElementNS: (namespaceURI: string, name: string) => Object.assign(new MiniNode(1, name), { ownerDocument: document, namespaceURI }),
    createTextNode: (nodeValue: string) => Object.assign(new MiniNode(3, '#text'), { ownerDocument: document, nodeValue }),
    createComment: (nodeValue: string) => Object.assign(new MiniNode(8, '#comment'), { ownerDocument: document, nodeValue }),
    activeElement: null as MiniNode | null,
  }) as MiniNode & Record<string, any>;
  const html = document.appendChild(document.createElement('html')), body = html.appendChild(document.createElement('body'));
  Object.assign(document, { documentElement: html, body, activeElement: body });
  const window = Object.assign(globalThis, { document, HTMLIFrameElement: class {}, HTMLElement: MiniNode, Node: MiniNode, IS_REACT_ACT_ENVIRONMENT: true, addEventListener() {}, removeEventListener() {},
    // No media query matches: a page of no particular width.
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) });
  Object.assign(globalThis, { window });
  const [{ createRoot }, { act }] = await Promise.all([import('react-dom/client'), import('react')]);
  const container = body.appendChild(document.createElement('div'));
  const root = createRoot(container as unknown as Element, { onCaughtError: () => {} });
  const all = (from: MiniNode): MiniNode[] => [from, ...from.childNodes.flatMap(all)];
  const off = (node: MiniNode) => { for (let at: MiniNode | null = node; at; at = at.parentNode) if ((at === node || at.nodeName === 'FIELDSET') && propsOf(at)?.disabled) return true; return false; };
  return {
    render: (element: ReactNode) => act(async () => { root.render(element); }),
    /** What the page says, dialogs drawn over it included. */
    text: () => body.textContent,
    /** The shown elements of one kind. */
    find: (name: string): ElementProps[] => all(body).filter(node => node.nodeName === name.toUpperCase()).flatMap(node => propsOf(node) ?? []),
    /** Of those, the ones the owner could use now: neither disabled nor inside a disabled group. */
    usable: (name: string): ElementProps[] => all(body).filter(node => node.nodeName === name.toUpperCase() && !off(node)).flatMap(node => propsOf(node) ?? []),
    /** An element by its classes (`.a.b`), to read or set where it is scrolled. */
    element: (selector: string) => { const found = body.querySelector(selector); if (!found) throw new Error(`No ${selector}`); return found; },
    /** Says how far from the top of the window elements are, by the same selectors. */
    lay: (positions: Record<string, number>) => { tops = positions; },
    /** Calls a handler of an element, as the browser would on the owner's action. */
    fire: (element: ElementProps, handler: string, event: object = {}) => act(async () => { element[handler](event); }),
    /** Presses the button that shows `label`. */
    press: (label: string) => act(async () => {
      const button = all(body).find(node => node.nodeName === 'BUTTON' && node.textContent === label);
      if (!button) throw new Error(`No button "${label}" in: ${body.textContent}`);
      propsOf(button)!.onClick();
    }),
  };
}
