// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Shogo Technologies, Inc.
import React, { memo, useMemo, type ReactNode } from "react";
import Markdown, { Renderer } from "react-native-marked";
import type { MarkedStyles } from "react-native-marked";
import { useColorScheme } from "nativewind";
import {
  ScrollView,
  Text,
  useWindowDimensions,
  View,
  type ColorValue,
  type ImageStyle,
  type TextStyle,
  type ViewStyle,
} from "react-native";
import { FileTypeIcon } from "./FileTypeIcon";
import {
  isMentionHref,
  linkifyBareUrls,
  linkifyFilePaths,
  mentionTargetFromHref,
  pathFromFileHref,
  rewriteLocalFileLinks,
  rewriteWorkspaceMedia,
  resolveRelativeLinks,
  type MentionTarget,
} from "./file-links";
import { MarkdownMediaNative } from "./MarkdownMediaNative";
import { useChatContextSafe } from "./ChatContext";
import { useShareFileOpener, type ShareFileTarget } from "./share-file-context";
import { parseInAppFileHref } from "../../lib/share-file-links";
import { openExternalLink } from "../../lib/open-external-link";
import { withHardBreaks } from "../../lib/markdown-breaks";
import { normalizeRichTextPaste } from "../../lib/rich-text-paste";
import { usePhoneLayout } from "../../lib/native-phone-layout";
import { useMobileWorkspaceChrome } from "../layout/MobileWorkspaceChromeContext";

/**
 * Semantic markdown palette. Light and dark values follow the GitHub gray
 * scale for structure, with color as the only accent: inline code reads as
 * body text on a neutral grey chip rather than as its own accent color.
 * Keep in sync with the `.chat-md` variables in `global.css` (web path).
 */
interface ThemeColors {
  text: ColorValue;
  heading: ColorValue;
  muted: ColorValue;
  link: ColorValue;
  codeBg: ColorValue;
  border: ColorValue;
  quoteBorder: ColorValue;
  tableHeaderBg: ColorValue;
  mentionBg: ColorValue;
  mentionText: ColorValue;
}

export type MarkdownVariant = "default" | "thinking" | "card";

export interface MarkdownTextProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  variant?: MarkdownVariant;
  /** Opens a workspace file when the text mentions its path. */
  onFilePress?: (path: string) => void;
  /** Mentioned paths that pass this check render as file chips. */
  fileExists?: (path: string) => boolean;
  /** Return true to handle a link in the app instead of opening it in a browser. */
  onLinkPress?: (href: string) => boolean;
  /** Opens a person's or agent's profile when their @-mention is tapped. */
  onMentionPress?: (target: MentionTarget) => void;
  /** Opens a file the API serves in the app's own viewer. */
  onShareFilePress?: (target: ShareFileTarget) => void;
}

const baseStyles: MarkedStyles = {
  text: { fontSize: 12, lineHeight: 18 },
  strong: { fontSize: 12, lineHeight: 18, fontWeight: "bold" },
  em: { fontSize: 12, lineHeight: 18, fontStyle: "italic" },
  codespan: {
    fontFamily: "monospace",
    fontSize: 12,
    borderRadius: 3,
  },
  code: {
    borderRadius: 6,
    padding: 10,
  },
  h1: { fontSize: 22, lineHeight: 28, fontWeight: "bold", marginBottom: 6 },
  h2: { fontSize: 20, lineHeight: 26, fontWeight: "bold", marginBottom: 5 },
  h3: { fontSize: 18, lineHeight: 24, fontWeight: "600", marginBottom: 4 },
  h4: { fontSize: 16, lineHeight: 22, fontWeight: "500" },
  list: { marginVertical: 2 },
  li: { fontSize: 12, lineHeight: 18 },
  link: { fontSize: 12, lineHeight: 18, textDecorationLine: "underline" },
  strikethrough: { fontSize: 12, lineHeight: 18 },
  hr: { height: 1, marginVertical: 8 },
  image: { borderRadius: 6 },
};

/**
 * The native-phone chat type scale: one body size (16/24), headings set by
 * weight instead of size, a 14px inline code, and a 12px paragraph rhythm
 * (SHO-296).
 *
 * `react-native-marked` renders each top-level token as its own FlatList
 * item, so a text part cannot strip the trailing space off its last block.
 * `paddingVertical: 6` splits the difference: 6 + 6 = the 12px between two
 * paragraphs, and each edge contributes 6px to `AssistantContent`'s 4px
 * row gap — 10–12px between a sentence and the activity row beside it.
 */
const PHONE_PARAGRAPH_GAP = 6
/** Gap between two list items (the library has none of its own). */
const PHONE_LIST_ITEM_GAP = 4
/** Space above a heading, on top of the paragraph gap below the block before it. */
const PHONE_HEADING_MARGIN_TOP = 8
const PHONE_HEADING_MARGIN_BOTTOM = 4

const phoneChatStyles: MarkedStyles = {
  ...baseStyles,
  text: { fontSize: 16, lineHeight: 24 },
  strong: { fontSize: 16, lineHeight: 24, fontWeight: "bold" },
  em: { fontSize: 16, lineHeight: 24, fontStyle: "italic" },
  link: { fontSize: 16, lineHeight: 24, textDecorationLine: "underline" },
  strikethrough: { fontSize: 16, lineHeight: 24 },
  paragraph: {
    paddingVertical: PHONE_PARAGRAPH_GAP,
    marginVertical: 0,
  },
  // A list block keeps the 2px container inset; the 4px between items plus
  // that inset lands a list at the same 8–12px block gap as a paragraph.
  list: { marginVertical: 2 },
  li: { fontSize: 16, lineHeight: 24, marginBottom: PHONE_LIST_ITEM_GAP },
  // One step under the body, not four: inline code is body text with a chip.
  codespan: { fontFamily: "monospace", fontSize: 14, borderRadius: 3 },
  // Headings differ by weight, not by size, and carry no rule under them in
  // a chat transcript.
  h1: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: "bold",
    marginVertical: 0,
    marginTop: PHONE_HEADING_MARGIN_TOP,
    marginBottom: PHONE_HEADING_MARGIN_BOTTOM,
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  h2: {
    fontSize: 17,
    lineHeight: 24,
    fontWeight: "bold",
    marginVertical: 0,
    marginTop: PHONE_HEADING_MARGIN_TOP,
    marginBottom: PHONE_HEADING_MARGIN_BOTTOM,
    paddingBottom: 0,
    borderBottomWidth: 0,
  },
  h3: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "600",
    marginVertical: 0,
    marginTop: PHONE_HEADING_MARGIN_TOP,
    marginBottom: PHONE_HEADING_MARGIN_BOTTOM,
  },
  h4: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: "600",
    marginVertical: 0,
    marginTop: PHONE_HEADING_MARGIN_TOP,
    marginBottom: PHONE_HEADING_MARGIN_BOTTOM,
  },
};

/**
 * A fenced code block is a horizontal `ScrollView` whose text the library
 * styles with the `em` preset, so its size cannot come from `MarkedStyles`.
 * The phone preset passes this instead; every other variant keeps passing the
 * `em` style the library would have used, leaving card and thinking output
 * untouched.
 */
const PHONE_CODE_BLOCK_TEXT: TextStyle = {
  fontFamily: "monospace",
  fontSize: 13,
  lineHeight: 20,
};

const thinkingStyles: MarkedStyles = {
  text: { fontSize: 14, lineHeight: 21 },
  strong: { fontSize: 14, lineHeight: 21, fontWeight: "bold" },
  em: { fontSize: 14, lineHeight: 21, fontStyle: "italic" },
  codespan: {
    fontFamily: "monospace",
    fontSize: 12,
    borderRadius: 3,
  },
  code: {
    borderRadius: 6,
    padding: 8,
  },
  h1: { fontSize: 19, lineHeight: 25, fontWeight: "bold", marginBottom: 4 },
  h2: { fontSize: 17, lineHeight: 23, fontWeight: "bold", marginBottom: 3 },
  h3: { fontSize: 15, lineHeight: 21, fontWeight: "600", marginBottom: 2 },
  h4: { fontSize: 14, lineHeight: 20, fontWeight: "500" },
  list: { marginVertical: 2 },
  li: { fontSize: 14, lineHeight: 21 },
  link: { fontSize: 14, lineHeight: 21, textDecorationLine: "underline" },
  strikethrough: { fontSize: 14, lineHeight: 21 },
  hr: { height: 1, marginVertical: 6 },
  image: { borderRadius: 6 },
};

/**
 * Compact body copy for markdown inside a tool card (a `project_call` request
 * or reply). The chat sizes — 16/24 on a phone — are wrong for a three-line
 * card, so headings, code padding and rules shrink to card scale while the
 * 12/18 body copy stays as it is.
 */
const cardStyles: MarkedStyles = {
  ...baseStyles,
  code: {
    borderRadius: 6,
    padding: 8,
  },
  h1: { fontSize: 16, lineHeight: 22, fontWeight: "bold", marginBottom: 4 },
  h2: { fontSize: 15, lineHeight: 21, fontWeight: "bold", marginBottom: 4 },
  h3: { fontSize: 14, lineHeight: 20, fontWeight: "600", marginBottom: 3 },
  h4: { fontSize: 13, lineHeight: 19, fontWeight: "500" },
  hr: { height: 1, marginVertical: 6 },
};

const lightColors: ThemeColors = {
  text: "#1f2328",
  heading: "#111827",
  muted: "#59636e",
  link: "#0969da",
  codeBg: "#e4e4e7",
  border: "#d1d9e0",
  quoteBorder: "#d1d9e0",
  tableHeaderBg: "#f6f8fa",
  mentionBg: "#fef08a",
  mentionText: "#422006",
};

const darkColors: ThemeColors = {
  text: "#e6edf3",
  heading: "#ffffff",
  muted: "#8b949e",
  link: "#4493f8",
  codeBg: "#333333",
  border: "#30363d",
  quoteBorder: "#30363d",
  tableHeaderBg: "#161b22",
  mentionBg: "rgba(250, 204, 21, 0.3)",
  mentionText: "#fef9c3",
};

// Thinking blocks are de-emphasized, so the palette is desaturated and the
// text stays a step below the main body.
const lightThinkingColors: ThemeColors = {
  text: "#737373",
  heading: "#525252",
  muted: "#a3a3a3",
  link: "#6b9bd2",
  codeBg: "#f0f0f0",
  border: "#e0e0e0",
  quoteBorder: "#e0e0e0",
  tableHeaderBg: "#f5f5f5",
  mentionBg: "#fef08a",
  mentionText: "#422006",
};

const darkThinkingColors: ThemeColors = {
  text: "#a0a0a0",
  heading: "#c4c4c4",
  muted: "#737373",
  link: "#7ba8d4",
  codeBg: "#252525",
  border: "#444444",
  quoteBorder: "#444444",
  tableHeaderBg: "#2a2a2a",
  mentionBg: "rgba(250, 204, 21, 0.3)",
  mentionText: "#fef9c3",
};

/**
 * Layers semantic colors onto a size preset. The library reads `theme.colors`
 * for defaults, but element overrides win, so each element gets an explicit
 * color here.
 */
function withColors(sizes: MarkedStyles, c: ThemeColors): MarkedStyles {
  return {
    ...sizes,
    text: { ...sizes.text, color: c.text },
    strong: { ...sizes.strong, color: c.heading },
    em: { ...sizes.em, color: c.text },
    link: { ...sizes.link, color: c.link },
    strikethrough: { ...sizes.strikethrough, color: c.muted },
    li: { ...sizes.li, color: c.text },
    h1: { ...sizes.h1, color: c.heading },
    h2: { ...sizes.h2, color: c.heading },
    h3: { ...sizes.h3, color: c.heading },
    h4: { ...sizes.h4, color: c.heading },
    codespan: { ...sizes.codespan, color: c.text, backgroundColor: c.codeBg },
    blockquote: {
      ...sizes.blockquote,
      borderLeftWidth: 3,
      borderLeftColor: c.quoteBorder,
      paddingLeft: 12,
    },
    hr: { ...sizes.hr, borderBottomColor: c.border },
    table: { ...sizes.table, borderColor: c.border },
  };
}

/**
 * Same per-column width as `react-native-marked`'s `getTableWidthArr`
 * (`viewport * 1.3 / 3`). Keep this in lockstep so native tables match
 * the library's layout, with nested scrolling enabled on top.
 */
const MARKED_TABLE_COLUMN_WIDTH_RATIO = 1.3 / 3;

/**
 * Tables need their own horizontal gesture recognizer. The default
 * react-native-marked renderer already puts tables in a horizontal
 * ScrollView, but it does not enable nested scrolling; on a phone the
 * parent chat ScrollView can therefore consume the gesture and leave the
 * right side of a wide table inaccessible.
 */
class NativePhoneMarkdownRenderer extends Renderer {
  constructor(
    private readonly tableWidth: number,
    private readonly tableHeaderBg: ColorValue,
    private readonly mentionColors: { bg: ColorValue; text: ColorValue },
    private readonly chipColors: { bg: ColorValue; text: ColorValue },
    private readonly onFilePress?: (path: string) => void,
    private readonly onLinkPress?: (href: string) => boolean,
    private readonly fileExists?: (path: string) => boolean,
    private readonly onMentionPress?: (target: MentionTarget) => void,
    private readonly onShareFilePress?: (target: ShareFileTarget) => void,
    private readonly codeBlockTextStyle?: TextStyle,
  ) {
    super();
  }

  override code(
    text: string,
    language?: string,
    containerStyle?: ViewStyle,
    textStyle?: TextStyle,
  ): ReactNode {
    return super.code(
      text,
      language,
      containerStyle,
      this.codeBlockTextStyle ?? textStyle,
    );
  }

  override link(
    children: string | ReactNode[],
    href: string,
    styles?: TextStyle,
    title?: string,
  ): ReactNode {
    if (isMentionHref(href)) {
      const mentionStyle = [
        styles,
        {
          textDecorationLine: "none" as const,
          fontWeight: "600" as const,
          color: this.mentionColors.text,
          backgroundColor: this.mentionColors.bg,
          borderRadius: 4,
        },
      ];
      const target = this.onMentionPress ? mentionTargetFromHref(href) : null;
      const openMention = this.onMentionPress;
      if (!target || !openMention) {
        return (
          <Text selectable testID="chat-mention" key={this.getKey()} style={mentionStyle}>
            {children}
          </Text>
        );
      }
      return (
        <Text
          selectable
          testID="chat-mention"
          accessibilityRole="button"
          accessibilityLabel={typeof children === "string" ? children : undefined}
          key={this.getKey()}
          onPress={() => openMention(target)}
          style={mentionStyle}
        >
          {children}
        </Text>
      );
    }
    const servedFile = parseInAppFileHref(href);
    if (servedFile && this.onShareFilePress) {
      const open = this.onShareFilePress;
      const { bg, text } = this.chipColors;
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={servedFile.name}
          testID="chat-file-chip"
          key={this.getKey()}
          onPress={() => open(servedFile)}
          style={[
            styles,
            {
              textDecorationLine: "none",
              fontWeight: "500",
              color: text,
              backgroundColor: bg,
              borderRadius: 6,
            },
          ]}
        >
          <FileTypeIcon path={servedFile.name} size={14} />
          {` ${servedFile.name} `}
        </Text>
      );
    }
    const path = pathFromFileHref(href);
    if (path && this.onFilePress && this.fileExists?.(path)) {
      const open = this.onFilePress;
      const { bg, text } = this.chipColors;
      return (
        <Text
          accessibilityRole="link"
          accessibilityLabel={path}
          testID="chat-file-chip"
          key={this.getKey()}
          onPress={() => open(path)}
          style={[
            styles,
            {
              textDecorationLine: "none",
              fontWeight: "500",
              color: text,
              backgroundColor: bg,
              borderRadius: 6,
            },
          ]}
        >
          <FileTypeIcon path={path} size={14} />
          {` ${path.split("/").pop() || path} `}
        </Text>
      );
    }
    if (path && this.onFilePress) {
      const open = this.onFilePress;
      return (
        <Text
          selectable
          accessibilityRole="link"
          accessibilityLabel={title || path}
          testID="chat-file-link"
          key={this.getKey()}
          onPress={() => open(path)}
          style={styles}
        >
          {children}
        </Text>
      );
    }
    const handle = this.onLinkPress;
    if (handle) {
      return (
        <Text
          selectable
          accessibilityRole="link"
          key={this.getKey()}
          onPress={() => {
            if (!handle(href)) void openExternalLink(href);
          }}
          style={styles}
        >
          {children}
        </Text>
      );
    }
    return super.link(children, href, styles, title);
  }

  override image(uri: string, alt?: string, _style?: ImageStyle, _title?: string): ReactNode {
    return <MarkdownMediaNative key={this.getKey()} src={uri} alt={alt} />;
  }

  override table(
    header: ReactNode[][],
    rows: ReactNode[][][],
    tableStyle?: ViewStyle,
    rowStyle?: ViewStyle,
    cellStyle?: ViewStyle
  ): ReactNode {
    const columnWidth = Math.floor(
      this.tableWidth * MARKED_TABLE_COLUMN_WIDTH_RATIO
    );
    const widthArr = Array(header.length).fill(columnWidth);
    const borderStyle = {
      borderColor: tableStyle?.borderColor as string | undefined,
      borderWidth: tableStyle?.borderWidth,
    };

    return (
      <ScrollView
        horizontal
        nestedScrollEnabled
        directionalLockEnabled
        showsHorizontalScrollIndicator
        contentContainerStyle={tableStyle}
      >
        <View style={[tableStyle, borderStyle]}>
          <View
            style={[
              { flexDirection: "row", backgroundColor: this.tableHeaderBg },
              rowStyle,
            ]}
          >
            {header.map((headerCell, index) => (
              <View
                key={`header-${index}`}
                style={[{ width: widthArr[index] }, cellStyle, borderStyle]}
              >
                {headerCell}
              </View>
            ))}
          </View>
          {rows.map((row, rowIndex) => (
            <View
              key={`row-${rowIndex}`}
              style={[{ flexDirection: "row" }, rowStyle]}
            >
              {row.map((cell, cellIndex) => (
                <View
                  key={`cell-${rowIndex}-${cellIndex}`}
                  style={[
                    { width: widthArr[cellIndex] },
                    cellStyle,
                    borderStyle,
                  ]}
                >
                  {cell}
                </View>
              ))}
            </View>
          ))}
        </View>
      </ScrollView>
    );
  }
}

// `react-native-marked` re-parses the entire markdown body on every render, so
// the streaming hot path on iOS / Android pays a parse cost for every token
// even when neither the children string nor the variant changed (the parent
// `AssistantContent` re-renders on each commit, which flows down here even
// when the parts array reference was only swapped because a *different* part
// further up the message changed).
//
// String comparison in JS is value-equal, so `prev.children === next.children`
// returns true whenever the rendered text is identical — even across
// reference-different allocations. We can short-circuit on length first to
// keep the common "still streaming, body grew" case from doing a full
// character compare on long bodies.
function markdownPropsEqual(prev: MarkdownTextProps, next: MarkdownTextProps) {
  if (prev.variant !== next.variant) return false;
  if (prev.className !== next.className) return false;
  if (prev.isStreaming !== next.isStreaming) return false;
  if (prev.onFilePress !== next.onFilePress) return false;
  if (prev.fileExists !== next.fileExists) return false;
  if (prev.onLinkPress !== next.onLinkPress) return false;
  if (prev.onShareFilePress !== next.onShareFilePress) return false;
  if (prev.onMentionPress !== next.onMentionPress) return false;
  const a = prev.children || "";
  const b = next.children || "";
  return a.length === b.length && a === b;
}

export const MarkdownText = memo(function MarkdownText({
  children,
  variant = "default",
  onFilePress,
  fileExists,
  onLinkPress,
  onMentionPress,
  onShareFilePress,
}: MarkdownTextProps) {
  const contextOpener = useShareFileOpener();
  const chatAgentUrl = useChatContextSafe()?.agentUrl ?? null;
  // A chat in a workspace hosted on a paired desktop leaves `file://` links: the
  // viewer needs that chat's runtime to reach them from a phone (SHO-625).
  const shareFileOpener = useMemo(() => {
    const open = onShareFilePress ?? contextOpener ?? null;
    if (!open) return undefined;
    if (!chatAgentUrl) return open;
    return (target: ShareFileTarget) => open({ ...target, agentUrl: chatAgentUrl });
  }, [onShareFilePress, contextOpener, chatAgentUrl]);
  const { colorScheme } = useColorScheme();
  const { width } = useWindowDimensions();
  const isPhoneLayout = usePhoneLayout();
  const usesMobileWorkspaceChrome = useMobileWorkspaceChrome();

  const isThinking = variant === "thinking";
  const isCard = variant === "card";
  const colors =
    colorScheme === "dark"
      ? isThinking
        ? darkThinkingColors
        : darkColors
      : isThinking
      ? lightThinkingColors
      : lightColors;
  const sizeStyles = isCard
    ? cardStyles
    : isThinking
    ? thinkingStyles
    : isPhoneLayout || usesMobileWorkspaceChrome
    ? phoneChatStyles
    : baseStyles;
  const isPhoneTypeScale = sizeStyles === phoneChatStyles;
  const styles = useMemo(
    () => withColors(sizeStyles, colors),
    [sizeStyles, colors],
  );
  // Library defaults for anything not styled above (e.g. image placeholders).
  const libraryTheme = useMemo(
    () => ({
      colors: {
        text: colors.text,
        code: colors.codeBg,
        link: colors.link,
        border: colors.border,
      },
    }),
    [colors],
  );

  const value = useMemo(() => {
    const normalized = withHardBreaks(
      rewriteLocalFileLinks(rewriteWorkspaceMedia(normalizeRichTextPaste(children || ""))),
    );
    // A bare relative href has no opener on a device; resolve it before the
    // markdown parser turns it into a link nothing can open.
    const resolved = resolveRelativeLinks(normalized, { fileLinks: !!onFilePress });
    const fileLinked = onFilePress ? linkifyFilePaths(resolved) : resolved;
    return linkifyBareUrls(fileLinked);
  }, [children, onFilePress]);
  const mentionColors = useMemo(
    () => ({ bg: colors.mentionBg, text: colors.mentionText }),
    [colors.mentionBg, colors.mentionText],
  );
  const chipColors = useMemo(
    () => ({ bg: colors.codeBg, text: colors.text }),
    [colors.codeBg, colors.text],
  );
  const renderer = useMemo(
    () =>
      new NativePhoneMarkdownRenderer(
        width,
        colors.tableHeaderBg,
        mentionColors,
        chipColors,
        onFilePress,
        onLinkPress,
        fileExists,
        onMentionPress,
        shareFileOpener,
        isPhoneTypeScale ? PHONE_CODE_BLOCK_TEXT : undefined,
      ),
    [
      width,
      colors.tableHeaderBg,
      mentionColors,
      chipColors,
      onFilePress,
      onLinkPress,
      fileExists,
      onMentionPress,
      shareFileOpener,
      isPhoneTypeScale,
    ],
  );

  return (
    <Markdown
      value={value}
      styles={styles}
      theme={libraryTheme}
      renderer={renderer}
      flatListProps={{
        scrollEnabled: false,
        style: { backgroundColor: "transparent" },
      }}
    />
  );
},
markdownPropsEqual);
