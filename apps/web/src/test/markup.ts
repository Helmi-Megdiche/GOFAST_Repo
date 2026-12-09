/** A tiny reader for server-rendered markup in tests (no DOM library in this app). */
export type MarkupNode = { tag: string; attrs: string; children: MarkupNode[] } | { text: string };

const VOID = new Set(["br", "hr", "img", "input", "meta", "link"]);

export function parseMarkup(html: string): MarkupNode[] {
  const root: { children: MarkupNode[] } = { children: [] };
  const stack: { children: MarkupNode[] }[] = [root];
  let last = 0;
  const push = (node: MarkupNode) => stack[stack.length - 1]!.children.push(node);
  for (const m of html.matchAll(/<(\/?)([a-zA-Z0-9]+)([^>]*?)(\/?)>/g)) {
    const index = m.index ?? 0;
    if (index > last) push({ text: html.slice(last, index) });
    last = index + m[0].length;
    if (m[1]) {
      stack.pop();
    } else {
      const node = { tag: m[2]!.toLowerCase(), attrs: m[3] ?? "", children: [] as MarkupNode[] };
      push(node);
      if (!m[4] && !VOID.has(node.tag)) stack.push(node);
    }
  }
  if (last < html.length) push({ text: html.slice(last) });
  return root.children;
}

export const isElement = (node: MarkupNode): node is Extract<MarkupNode, { tag: string }> =>
  "tag" in node;

export function textOf(nodes: MarkupNode[]): string {
  return nodes
    .map((node) => (isElement(node) ? textOf(node.children) : node.text))
    .join("")
    .replaceAll("&#x27;", "'");
}

/** The element children, ignoring bare text. */
export const elementsOf = (node: MarkupNode) =>
  isElement(node) ? node.children.filter(isElement) : [];
