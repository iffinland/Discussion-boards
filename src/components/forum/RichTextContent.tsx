import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';

import type { QdnImageTagReference } from '../../services/forum/richText';
import {
  parseRichText,
  sanitizeImageSource,
  type RichTextNode,
} from '../../services/forum/richTextParser';
import type { ForumVideoReference } from '../../services/forum/videoEmbed';
import { forumQdnService } from '../../services/qdn/forumQdnService';
import HighlightedText from '../common/HighlightedText';
import ImagePreviewModal from './ImagePreviewModal';
import VideoPreviewModal from './VideoPreviewModal';

type RichTextContentProps = {
  value: string;
  className?: string;
  highlightQuery?: string;
};

type RenderOptions = {
  highlightQuery: string;
  onOpenImage: (source: string) => void;
  onOpenVideo: (reference: ForumVideoReference) => void;
};

const PostImage = ({
  src,
  onOpen,
}: {
  src: string;
  onOpen: (source: string) => void;
}) => (
  <figure className="my-3">
    <img
      src={src}
      alt="Post image thumbnail"
      loading="lazy"
      onClick={() => onOpen(src)}
      className="h-32 w-auto max-w-[min(100%,18rem)] cursor-zoom-in rounded-lg border border-slate-200 bg-slate-100 object-cover shadow-sm transition hover:scale-[1.01] hover:shadow-md"
    />
    <figcaption className="mt-1 text-xs text-slate-500">
      Click image to enlarge
    </figcaption>
  </figure>
);

const QdnImage = ({
  reference,
  onOpen,
}: {
  reference: QdnImageTagReference;
  onOpen: (source: string) => void;
}) => {
  const { service, name, identifier, filename } = reference;
  const placeholderRef = useRef<HTMLDivElement | null>(null);
  const [isVisible, setIsVisible] = useState(false);
  /** `undefined` while loading, `null` when the image is not available. */
  const [src, setSrc] = useState<string | null | undefined>(undefined);

  useEffect(() => {
    const element = placeholderRef.current;
    if (!element || isVisible) {
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      setIsVisible(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setIsVisible(true);
        }
      },
      { rootMargin: '180px 0px' }
    );
    observer.observe(element);
    return () => {
      observer.disconnect();
    };
  }, [isVisible]);

  useEffect(() => {
    if (!isVisible) {
      return;
    }

    let active = true;
    setSrc(undefined);
    forumQdnService
      .getPostImageResourceUrl({ service, name, identifier, filename })
      .then((url) => {
        if (active) {
          setSrc(sanitizeImageSource(url));
        }
      })
      .catch(() => {
        if (active) {
          setSrc(null);
        }
      });
    return () => {
      active = false;
    };
  }, [filename, identifier, isVisible, name, service]);

  if (src) {
    return <PostImage src={src} onOpen={onOpen} />;
  }
  if (src === null) {
    return (
      <div className="my-3 max-w-xs rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-800">
        QDN image is not available yet.
      </div>
    );
  }
  return (
    <div
      ref={placeholderRef}
      className="my-3 flex w-full max-w-xs items-center gap-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-left shadow-sm"
    >
      <span className="flex h-12 w-16 flex-shrink-0 items-center justify-center rounded-md bg-slate-200 text-xs font-semibold text-slate-600 shadow-sm">
        IMG
      </span>
      <span className="min-w-0">
        <span className="block truncate text-sm font-semibold text-slate-900">
          QDN image
        </span>
        <span className="mt-1 block text-xs text-slate-600">
          Loading when visible
        </span>
      </span>
    </div>
  );
};

const QdnVideoButton = ({
  reference,
  onOpen,
}: {
  reference: ForumVideoReference;
  onOpen: (reference: ForumVideoReference) => void;
}) => (
  <button
    type="button"
    onClick={() => onOpen(reference)}
    className="my-3 flex w-full max-w-sm items-center gap-3 rounded-lg border border-cyan-200 bg-cyan-50/80 p-3 text-left shadow-sm transition hover:border-cyan-300 hover:bg-cyan-50"
  >
    <span className="flex h-12 w-16 flex-shrink-0 items-center justify-center rounded-md bg-slate-950 text-white shadow-sm">
      ▶
    </span>
    <span className="min-w-0">
      <span className="block truncate text-sm font-semibold text-slate-900">
        {reference.title || 'QDN video'}
      </span>
      <span className="mt-1 block text-xs text-slate-600">
        Click to load video from QDN
      </span>
    </span>
  </button>
);

const CodeBlock = ({ children }: { children: ReactNode }) => (
  <div className="my-4 overflow-hidden rounded-xl border border-slate-800 bg-slate-950 shadow-sm">
    <div className="flex items-center justify-between border-b border-slate-800 bg-slate-900/95 px-3 py-2">
      <span className="text-[11px] font-semibold uppercase tracking-[0.2em] text-cyan-300">
        Code
      </span>
      <span className="text-[11px] text-slate-400">formatted block</span>
    </div>
    <pre className="overflow-x-auto px-4 py-3 text-[13px] leading-6 text-slate-100">
      <code className="font-mono">{children}</code>
    </pre>
  </div>
);

const renderContainer = (
  node: Extract<RichTextNode, { type: 'container' }>,
  options: RenderOptions
) => {
  const isList = node.tag === 'ul' || node.tag === 'ol';
  const children = renderNodes(
    isList
      ? node.children.filter(
          (child) =>
            child.type !== 'break' &&
            !(child.type === 'text' && !child.text.trim())
        )
      : node.children,
    options
  );

  switch (node.tag) {
    case 'h2':
      return (
        <h2 className="mt-4 mb-2 text-xl font-bold tracking-tight text-slate-900">
          {children}
        </h2>
      );
    case 'h3':
      return (
        <h3 className="mt-3 mb-2 text-lg font-bold tracking-tight text-slate-900">
          {children}
        </h3>
      );
    case 'b':
      return <strong>{children}</strong>;
    case 'i':
      return <em>{children}</em>;
    case 'u':
      return <u>{children}</u>;
    case 's':
      return <s>{children}</s>;
    case 'quote':
      return (
        <blockquote className="my-2 border-l-2 border-slate-300 pl-3 text-slate-600">
          {children}
        </blockquote>
      );
    case 'ul':
      return <ul className="my-3 list-disc space-y-1 pl-5">{children}</ul>;
    case 'ol':
      return <ol className="my-3 list-decimal space-y-1 pl-5">{children}</ol>;
    case 'li':
      return <li>{children}</li>;
    case 'color':
      return <span style={{ color: node.color }}>{children}</span>;
  }
};

const renderNode = (node: RichTextNode, options: RenderOptions): ReactNode => {
  const highlight = (text: string) => (
    <HighlightedText text={text} query={options.highlightQuery} />
  );

  switch (node.type) {
    case 'text':
      return highlight(node.text);
    case 'break':
      return <br />;
    case 'link':
      return (
        <a
          href={node.href}
          className="text-brand-primary font-medium underline underline-offset-2 break-all transition hover:text-cyan-700"
        >
          {highlight(node.href)}
        </a>
      );
    case 'code':
      return node.isInline ? (
        <code className="rounded-md border border-slate-300 bg-slate-100 px-1.5 py-0.5 font-mono text-[0.92em] text-slate-800">
          {highlight(node.text)}
        </code>
      ) : (
        <CodeBlock>{highlight(node.text)}</CodeBlock>
      );
    case 'image':
      return <PostImage src={node.src} onOpen={options.onOpenImage} />;
    case 'qdnImage':
      return (
        <QdnImage reference={node.reference} onOpen={options.onOpenImage} />
      );
    case 'qdnVideo':
      return (
        <QdnVideoButton
          reference={node.reference}
          onOpen={options.onOpenVideo}
        />
      );
    case 'container':
      return renderContainer(node, options);
  }
};

const renderNodes = (nodes: RichTextNode[], options: RenderOptions) =>
  nodes.map((node, index) => (
    <Fragment key={index}>{renderNode(node, options)}</Fragment>
  ));

const RichTextContent = ({
  value,
  className,
  highlightQuery = '',
}: RichTextContentProps) => {
  const [previewImageSrc, setPreviewImageSrc] = useState<string | null>(null);
  const [previewVideoReference, setPreviewVideoReference] =
    useState<ForumVideoReference | null>(null);
  const content = useMemo(
    () =>
      renderNodes(parseRichText(value), {
        highlightQuery,
        onOpenImage: setPreviewImageSrc,
        onOpenVideo: setPreviewVideoReference,
      }),
    [highlightQuery, value]
  );

  return (
    <>
      <div className={className}>{content}</div>
      <ImagePreviewModal
        isOpen={previewImageSrc !== null}
        imageSrc={previewImageSrc}
        onClose={() => setPreviewImageSrc(null)}
      />
      <VideoPreviewModal
        isOpen={previewVideoReference !== null}
        reference={previewVideoReference}
        onClose={() => setPreviewVideoReference(null)}
      />
    </>
  );
};

export default RichTextContent;
