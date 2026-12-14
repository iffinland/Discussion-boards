import { parseQdnImageTagPayload, type QdnImageTagReference } from './richText';
import {
  parseQdnVideoTagPayload,
  type ForumVideoReference,
} from './videoEmbed';

/*
 * Post text is untrusted. It is parsed once into this tree, and React creates
 * the elements from it. Nothing in a post is ever handled as HTML.
 */

export type RichTextContainerTag =
  | 'h2'
  | 'h3'
  | 'b'
  | 'i'
  | 'u'
  | 's'
  | 'quote'
  | 'ul'
  | 'ol'
  | 'li'
  | 'color';

export type RichTextNode =
  | { type: 'text'; text: string }
  | { type: 'break' }
  | { type: 'link'; href: string }
  | { type: 'code'; text: string; isInline: boolean }
  | { type: 'image'; src: string }
  | { type: 'qdnImage'; reference: QdnImageTagReference }
  | { type: 'qdnVideo'; reference: ForumVideoReference }
  | {
      type: 'container';
      tag: RichTextContainerTag;
      color?: string;
      children: RichTextNode[];
    };

type OpenTag = {
  tag: RichTextContainerTag;
  color?: string;
  source: string;
  children: RichTextNode[];
};

const MAX_DEPTH = 24;
const TAG_SOURCE =
  '\\[(\\/?)(h2|h3|icode|b|i|u|s|quote|code|ul|ol|li|color|imgqdn|img|videoqdn)(?:=(#[0-9a-f]{6}))?\\]';
/** The content of these tags is taken as it is, up to the closing tag. */
const VERBATIM_TAGS = new Set(['code', 'icode', 'img', 'imgqdn', 'videoqdn']);
const QORTAL_LINK_SOURCE = 'qortal:\\/\\/[^\\s<>"]+';
const TRAILING_PUNCTUATION_PATTERN = /[.,!?;:)\]}]+$/;

/** Accepts only addresses that can be nothing but a picture. */
export const sanitizeImageSource = (value: string): string | null => {
  const source = value.trim();
  if (/^https?:\/\//i.test(source) || /^data:image\//i.test(source)) {
    return source;
  }
  if (!source.startsWith('/') || source.startsWith('//')) {
    return null;
  }

  try {
    const base = 'https://node.invalid';
    const url = new URL(source, base);
    return url.origin === base && /^\/(arbitrary|render)\//.test(url.pathname)
      ? `${url.pathname}${url.search}`
      : null;
  } catch {
    return null;
  }
};

const parseText = (text: string): RichTextNode[] => {
  const nodes: RichTextNode[] = [];
  const pushText = (value: string) => {
    value.split('\n').forEach((line, index) => {
      if (index > 0) {
        nodes.push({ type: 'break' });
      }
      if (line) {
        nodes.push({ type: 'text', text: line });
      }
    });
  };

  let position = 0;
  for (const match of text.matchAll(new RegExp(QORTAL_LINK_SOURCE, 'gi'))) {
    const href = match[0].replace(TRAILING_PUNCTUATION_PATTERN, '');
    if (href.length <= 'qortal://'.length) {
      continue;
    }
    pushText(text.slice(position, match.index));
    nodes.push({ type: 'link', href });
    position = match.index + href.length;
  }
  pushText(text.slice(position));
  return nodes;
};

const parseVerbatim = (tag: string, content: string): RichTextNode[] => {
  switch (tag) {
    case 'code':
    case 'icode':
      return [{ type: 'code', text: content, isInline: tag === 'icode' }];
    case 'img': {
      const src = sanitizeImageSource(content);
      return src ? [{ type: 'image', src }] : [];
    }
    case 'imgqdn': {
      const reference = parseQdnImageTagPayload(content);
      return reference ? [{ type: 'qdnImage', reference }] : [];
    }
    default: {
      const reference = parseQdnVideoTagPayload(content);
      return reference ? [{ type: 'qdnVideo', reference }] : [];
    }
  }
};

export const parseRichText = (value: string): RichTextNode[] => {
  const text = value.replace(/\r\n?/g, '\n');
  const lowerText = text.toLowerCase();
  const tagPattern = new RegExp(TAG_SOURCE, 'gi');
  const root: RichTextNode[] = [];
  const open: OpenTag[] = [];
  // Closing tags that will follow for tags that were already closed early.
  const closedEarly = new Map<string, number>();
  const withoutClosingTag = new Set<string>();
  let position = 0;

  const append = (nodes: RichTextNode[]) => {
    const target = open.length > 0 ? open[open.length - 1].children : root;
    nodes.forEach((node) => target.push(node));
  };
  const close = () => {
    const item = open.pop();
    if (item) {
      append([
        {
          type: 'container',
          tag: item.tag,
          color: item.color,
          children: item.children,
        },
      ]);
    }
  };

  for (
    let match = tagPattern.exec(text);
    match;
    match = tagPattern.exec(text)
  ) {
    const [source, slash, rawTag, color] = match;
    const tag = rawTag.toLowerCase();
    append(parseText(text.slice(position, match.index)));
    position = match.index + source.length;

    if (slash) {
      const depth = open.map((item) => item.tag as string).lastIndexOf(tag);
      if (depth >= 0 && !color) {
        while (open.length > depth) {
          const inner = open[open.length - 1].tag;
          if (open.length - 1 > depth) {
            closedEarly.set(inner, (closedEarly.get(inner) ?? 0) + 1);
          }
          close();
        }
      } else if ((closedEarly.get(tag) ?? 0) > 0) {
        closedEarly.set(tag, (closedEarly.get(tag) ?? 0) - 1);
      } else {
        append([{ type: 'text', text: source }]);
      }
      continue;
    }

    if (VERBATIM_TAGS.has(tag) && !color && !withoutClosingTag.has(tag)) {
      const closing = `[/${tag}]`;
      const end = lowerText.indexOf(closing, position);
      if (end >= 0) {
        append(parseVerbatim(tag, text.slice(position, end)));
        position = end + closing.length;
        tagPattern.lastIndex = position;
        continue;
      }
      withoutClosingTag.add(tag);
    }

    const parent = open[open.length - 1]?.tag;
    const isAllowed =
      !VERBATIM_TAGS.has(tag) &&
      open.length < MAX_DEPTH &&
      Boolean(color) === (tag === 'color') &&
      (tag !== 'li' || parent === 'ul' || parent === 'ol');
    if (isAllowed) {
      open.push({
        tag: tag as RichTextContainerTag,
        color,
        source,
        children: [],
      });
    } else {
      append([{ type: 'text', text: source }]);
    }
  }

  append(parseText(text.slice(position)));
  // A tag that was never closed is ordinary text.
  while (open.length > 0) {
    const item = open.pop();
    if (item) {
      append([{ type: 'text', text: item.source }, ...item.children]);
    }
  }
  return root;
};
