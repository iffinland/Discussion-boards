export type RichTextFormatType =
  | 'heading2'
  | 'heading3'
  | 'inlineCode'
  | 'bold'
  | 'italic'
  | 'underline'
  | 'strike'
  | 'quote'
  | 'code'
  | 'unorderedList'
  | 'orderedList';

export type QdnImageTagReference = {
  service: 'IMAGE';
  name: string;
  identifier: string;
  filename?: string;
};

export const RICH_TEXT_IMAGE_LIMITS = {
  maxBytes: 2 * 1024 * 1024,
  maxWidth: 1920,
  maxHeight: 1080,
  acceptedTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
} as const;

type ApplyWrapFormatInput = {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  openTag: string;
  closeTag: string;
  placeholder?: string;
};

export type ApplyWrapFormatResult = {
  value: string;
  nextSelectionStart: number;
  nextSelectionEnd: number;
};

type ApplyListFormatInput = {
  value: string;
  selectionStart: number;
  selectionEnd: number;
  ordered: boolean;
};

const decodeQdnTagPart = (value: string) => {
  try {
    return decodeURIComponent(value.trim());
  } catch {
    return value.trim();
  }
};

export const parseQdnImageTagPayload = (
  payload: string
): QdnImageTagReference | null => {
  const [rawName, rawIdentifier, rawFilename] = payload.split('|');
  if (!rawName || !rawIdentifier) {
    return null;
  }

  const name = decodeQdnTagPart(rawName);
  const identifier = decodeQdnTagPart(rawIdentifier);
  const filename = rawFilename ? decodeQdnTagPart(rawFilename) : undefined;
  if (!name || !identifier) {
    return null;
  }

  return {
    service: 'IMAGE',
    name,
    identifier,
    filename,
  };
};

export const encodeQdnImageTag = (reference: {
  name: string;
  identifier: string;
  filename?: string;
}) => {
  const name = encodeURIComponent(reference.name.trim());
  const identifier = encodeURIComponent(reference.identifier.trim());
  const filename = reference.filename?.trim()
    ? `|${encodeURIComponent(reference.filename.trim())}`
    : '';
  return `[imgqdn]${name}|${identifier}${filename}[/imgqdn]`;
};

export const applyWrapFormat = ({
  value,
  selectionStart,
  selectionEnd,
  openTag,
  closeTag,
  placeholder = 'text',
}: ApplyWrapFormatInput): ApplyWrapFormatResult => {
  const before = value.slice(0, selectionStart);
  const selected = value.slice(selectionStart, selectionEnd);
  const after = value.slice(selectionEnd);

  if (!selected) {
    const nextValue = `${before}${openTag}${placeholder}${closeTag}${after}`;
    return {
      value: nextValue,
      nextSelectionStart: selectionStart + openTag.length,
      nextSelectionEnd: selectionStart + openTag.length + placeholder.length,
    };
  }

  const wrapped = `${openTag}${selected}${closeTag}`;
  const nextValue = `${before}${wrapped}${after}`;
  return {
    value: nextValue,
    nextSelectionStart: selectionStart + openTag.length,
    nextSelectionEnd: selectionStart + openTag.length + selected.length,
  };
};

export const applyListFormat = ({
  value,
  selectionStart,
  selectionEnd,
  ordered,
}: ApplyListFormatInput): ApplyWrapFormatResult => {
  const before = value.slice(0, selectionStart);
  const selected = value.slice(selectionStart, selectionEnd);
  const after = value.slice(selectionEnd);
  const listTag = ordered ? 'ol' : 'ul';

  if (!selected.trim()) {
    const placeholder = '[li]List item[/li]';
    const wrapped = `[${listTag}]${placeholder}[/${listTag}]`;
    const nextValue = `${before}${wrapped}${after}`;
    const start = before.length + `[${listTag}]`.length;
    return {
      value: nextValue,
      nextSelectionStart: start,
      nextSelectionEnd: start + placeholder.length,
    };
  }

  const lines = selected
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return {
      value,
      nextSelectionStart: selectionStart,
      nextSelectionEnd: selectionEnd,
    };
  }

  const wrappedLines = lines.map((line) => `[li]${line}[/li]`).join('');
  const wrapped = `[${listTag}]${wrappedLines}[/${listTag}]`;
  const nextValue = `${before}${wrapped}${after}`;
  return {
    value: nextValue,
    nextSelectionStart: before.length,
    nextSelectionEnd: before.length + wrapped.length,
  };
};

export const formatToTags: Record<RichTextFormatType, [string, string]> = {
  heading2: ['[h2]', '[/h2]'],
  heading3: ['[h3]', '[/h3]'],
  inlineCode: ['[icode]', '[/icode]'],
  bold: ['[b]', '[/b]'],
  italic: ['[i]', '[/i]'],
  underline: ['[u]', '[/u]'],
  strike: ['[s]', '[/s]'],
  quote: ['[quote]', '[/quote]'],
  code: ['[code]', '[/code]'],
  unorderedList: ['[ul]', '[/ul]'],
  orderedList: ['[ol]', '[/ol]'],
};
