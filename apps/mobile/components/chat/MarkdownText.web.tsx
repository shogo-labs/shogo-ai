// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import React, {
  createContext,
  memo,
  useContext,
  useMemo,
  type AnchorHTMLAttributes,
  type KeyboardEvent,
  type MouseEvent,
  type ReactNode,
} from "react"
import { useWindowDimensions } from "react-native"
import { Streamdown, defaultRehypePlugins, defaultUrlTransform } from "streamdown"
import "streamdown/styles.css"
import { useMobileWorkspaceChrome } from "../layout/MobileWorkspaceChromeContext"
import { usePhoneLayoutOverride } from "../../lib/native-phone-layout"
import { normalizeRichTextPaste } from "../../lib/rich-text-paste"
import {
  FILE_HREF_PREFIX,
  IMAGE_SRC_PREFIX,
  isMentionHref,
  linkifyBareUrls,
  linkifyFilePaths,
  mentionTargetFromHref,
  pathFromFileHref,
  rewriteLocalFileLinks,
  rewriteWorkspaceMedia,
  resolveRelativeLinks,
  type MentionTarget,
} from "./file-links"
import { MarkdownMedia } from "./MarkdownMedia.web"
import { FileTypeIcon } from "./FileTypeIcon.web"
import { useChatShareFileOpener } from "./share-file-context"
import { LOCAL_FILE_HREF_PREFIX, parseInAppFileHref } from "../../lib/share-file-links"
import { withHardBreaks } from "../../lib/markdown-breaks"
import type { MarkdownVariant } from "./MarkdownText"

export interface MarkdownTextProps {
  children: string
  className?: string
  /**
   * `false` renders the text as finished markdown (one parse, no
   * incomplete-markdown repair). Leave unset for text that may still grow.
   */
  isStreaming?: boolean
  /**
   * Type scale. `card` pins the compact 12/18 body copy a tool card needs
   * regardless of the outer window width; the palette is unchanged.
   */
  variant?: MarkdownVariant
  /** Opens a workspace file when the text mentions its path. */
  onFilePress?: (path: string) => void
  /** Mentioned paths that pass this check render as file chips. */
  fileExists?: (path: string) => boolean
  /** Return true to handle a link in the app instead of navigating to it. */
  onLinkPress?: (href: string) => boolean
  /** Opens a person's or agent's profile when their @-mention is tapped. */
  onMentionPress?: (target: MentionTarget) => void
}

const linkSafetyOff = { enabled: false as const }

type RehypePlugins = NonNullable<React.ComponentProps<typeof Streamdown>["rehypePlugins"]>

/**
 * Streamdown's own rehype chain, with the hardener's block policy set to
 * `text-only` (SHO-413).
 *
 * `rehype-harden` defaults to `"indicator"`, which replaces a link it refuses
 * to open with `<span title="Blocked URL: …">text [blocked]</span>` and a
 * refused image with `[Image blocked: …]`. Chat should never show either: a
 * refused link renders as its own text and stays non-clickable, and a refused
 * image renders as its alt text. Every other plugin and option is Streamdown's
 * default, so `javascript:`/`data:`/`file:` are still neutralised. Built once
 * at module scope so the memoised parser sees a stable list.
 */
const rehypePlugins: RehypePlugins = Object.entries(defaultRehypePlugins).map(
  ([name, plugin]) => {
    if (name !== "harden" || !Array.isArray(plugin)) return plugin
    const [harden, options] = plugin as [unknown, Record<string, unknown>]
    return [
      harden,
      { ...options, linkBlockPolicy: "text-only", imageBlockPolicy: "text-only" },
    ] as unknown as RehypePlugins[number]
  },
)

/**
 * The file index reaches the links through context, not through the
 * `components` map: streamdown@2.7.0's outer `memo` compares `children`,
 * `mode` and `isAnimating` but not `components`, so a new `fileExists` handed
 * to `FileAwareLink` as a prop would never reach a link whose text had not
 * changed — the chip state would freeze at the last text or mode change
 * (SHO-280). Context propagates through a memo boundary, so the links
 * re-render on their own and the markdown is not re-parsed.
 */
const FileExistsContext = createContext<((path: string) => boolean) | undefined>(undefined)

// Streamdown re-parses the full markdown body on every render. String
// comparison in JS is value-equal, so `prev.children === next.children` does
// already bail out when the rendered text is character-identical between two
// commits. We add an explicit length check first so the common
// "still-streaming, body grew" case fails fast without doing a full character
// compare on long strings, and we explicitly include `className` (the
// previous equality fn ignored it).
function markdownPropsEqual(prev: MarkdownTextProps, next: MarkdownTextProps) {
  if (prev.isStreaming !== next.isStreaming) return false
  if (prev.variant !== next.variant) return false
  if (prev.className !== next.className) return false
  if (prev.onFilePress !== next.onFilePress) return false
  if (prev.fileExists !== next.fileExists) return false
  if (prev.onLinkPress !== next.onLinkPress) return false
  if (prev.onMentionPress !== next.onMentionPress) return false
  const a = prev.children || ""
  const b = next.children || ""
  return a.length === b.length && a === b
}

function FileAwareLink({
  href,
  onFilePress,
  onLinkPress,
  children,
  node: _node,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement> & {
  onFilePress?: (path: string) => void
  onLinkPress?: (href: string) => boolean
  node?: unknown
}) {
  const openShareFile = useChatShareFileOpener()
  const fileExists = useContext(FileExistsContext)
  // A link to a file the app serves is a chip, never an <a href> that leaves
  // the app: clicking it opens the file in the side pane (or the modal).
  const servedFile = typeof href === "string" ? parseInAppFileHref(href) : null
  if (servedFile && openShareFile) {
    const open = openShareFile
    return (
      <a
        href={href}
        title={servedFile.name}
        className="chat-file-chip"
        data-testid="chat-file-chip"
        data-file-kind={servedFile.kind}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          open(servedFile)
        }}
      >
        <FileTypeIcon path={servedFile.name} size={14} />
        <span>{servedFile.name}</span>
      </a>
    )
  }
  const path = typeof href === "string" ? pathFromFileHref(href) : null
  if (path && onFilePress && fileExists?.(path)) {
    const open = onFilePress
    return (
      <a
        href={href}
        title={path}
        className="chat-file-chip"
        data-testid="chat-file-chip"
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          open(path)
        }}
      >
        <FileTypeIcon path={path} size={14} />
        <span>{path.split("/").pop() || path}</span>
      </a>
    )
  }
  if (path && onFilePress) {
    const open = onFilePress
    return (
      <a
        {...rest}
        href={href}
        data-testid="chat-file-link"
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          event.preventDefault()
          open(path)
        }}
      >
        {children}
      </a>
    )
  }
  // Everything else the host wants to keep in the app — a link to a message,
  // for one. The href stays on the anchor so copying or a middle-click still
  // works; only a plain click is taken over.
  if (onLinkPress && typeof href === "string") {
    const handle = onLinkPress
    return (
      <a
        {...rest}
        href={href}
        onClick={(event: MouseEvent<HTMLAnchorElement>) => {
          if (handle(href)) event.preventDefault()
        }}
      >
        {children}
      </a>
    )
  }
  return (
    <a {...rest} href={href}>
      {children}
    </a>
  )
}

function MentionHighlight({
  children,
  target,
  onPress,
}: {
  children?: ReactNode
  target?: MentionTarget | null
  onPress?: (target: MentionTarget) => void
}) {
  const pressableTarget = target && onPress ? target : null
  const open = onPress
  return (
    <span
      data-testid="chat-mention"
      className="rounded bg-yellow-200 px-0.5 font-semibold text-yellow-950 dark:bg-yellow-400/30 dark:text-yellow-100"
      role={pressableTarget ? "button" : undefined}
      tabIndex={pressableTarget ? 0 : undefined}
      onClick={pressableTarget ? () => open!(pressableTarget) : undefined}
      onKeyDown={
        pressableTarget
          ? (event: KeyboardEvent<HTMLSpanElement>) => {
              if (event.key !== "Enter" && event.key !== " ") return
              event.preventDefault()
              open!(pressableTarget)
            }
          : undefined
      }
    >
      {children}
    </span>
  )
}

export const MarkdownText = memo(
  function MarkdownText({
    children,
    className,
    isStreaming,
    variant = "default",
    onFilePress,
    fileExists,
    onLinkPress,
    onMentionPress,
  }: MarkdownTextProps) {
    const usesMobileWorkspaceChrome = useMobileWorkspaceChrome()
    const phoneLayoutOverride = usePhoneLayoutOverride()
    const { width } = useWindowDimensions()
    const usesCompactChatTypography = phoneLayoutOverride === false
    const usesMobileChatTypography =
      usesMobileWorkspaceChrome || (phoneLayoutOverride === null && width < 640)
    // A tool card's body is card-sized wherever it renders; the 16px mobile
    // chat scale would blow a three-line card open on a phone-width window.
    const baseClassName =
      variant === "card" || usesCompactChatTypography
        ? "chat-md chat-md-compact"
        : usesMobileChatTypography
        ? "chat-md chat-md-mobile"
        : "chat-md"
    const cls = className ? `${baseClassName} ${className}` : baseClassName
    const source = children || ""
    const body = useMemo(() => {
      const normalized = withHardBreaks(
        rewriteLocalFileLinks(rewriteWorkspaceMedia(normalizeRichTextPaste(source))),
      )
      // A relative link we wrote cannot be opened by a browser: Streamdown's
      // hardener replaces it with `[blocked]`. Resolve it before it parses.
      const resolved = resolveRelativeLinks(normalized, { fileLinks: !!onFilePress })
      const fileLinked = onFilePress ? linkifyFilePaths(resolved) : resolved
      return linkifyBareUrls(fileLinked)
    }, [onFilePress, source])
    const components = useMemo(
      () => ({
        a: (props: AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) =>
          isMentionHref(props.href) ? (
            <MentionHighlight
              target={mentionTargetFromHref(props.href)}
              onPress={onMentionPress}
            >
              {props.children}
            </MentionHighlight>
          ) : (
            <FileAwareLink {...props} onFilePress={onFilePress} onLinkPress={onLinkPress} />
          ),
        img: ({ src, alt }: { src?: string | Blob; alt?: string; node?: unknown }) => (
          <MarkdownMedia src={typeof src === "string" ? src : null} alt={alt} />
        ),
      }),
      [onFilePress, onLinkPress, onMentionPress],
    )
    return (
      <FileExistsContext.Provider value={fileExists}>
        <Streamdown
          className={cls}
          mode={isStreaming === false ? "static" : "streaming"}
          isAnimating={isStreaming}
          linkSafety={linkSafetyOff}
          controls={false}
          components={components}
          rehypePlugins={rehypePlugins}
          urlTransform={(url, key, node) =>
            url.startsWith(FILE_HREF_PREFIX) ||
            url.startsWith(IMAGE_SRC_PREFIX) ||
            url.startsWith(LOCAL_FILE_HREF_PREFIX) ||
            isMentionHref(url)
              ? url
              : defaultUrlTransform(url, key, node)
          }
        >
          {body}
        </Streamdown>
      </FileExistsContext.Provider>
    )
  },
  markdownPropsEqual,
)
