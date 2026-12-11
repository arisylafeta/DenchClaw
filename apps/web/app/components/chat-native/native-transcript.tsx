"use client";

import { Fragment, memo, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { fenceAlignedText } from "./aligned-text";
import type { NativeTranscriptProps } from "./types";
import { ErrorCard } from "./panels";
import { displayTurns, WorkBlock } from "./work-block";
import { transcriptBlocks } from "./transcript-blocks";
import { NoticeLine } from "./notice-line";
import { CopyTurnButton } from "./copy-turn-button";
import { SenderAvatar, type ChatSender } from "./sender-avatar";
import { AttachmentChips } from "./attachment-chips";
import { parseUserAttachments } from "./attachments";
import { hasArtifactBlocks, splitArtifactBlocks } from "@/lib/mail-artifacts";
import { ArtifactCard } from "../mail-message-card";
import { splitVisualBlocks } from "@/lib/visual-blocks";
import { VisualBlock } from "./visual-block";
import { chatImageSource, rawFileLinkPath } from "@/lib/raw-file-link";

function UserContent({ html, text }: { html?: string; text: string }) {
  const [content, setContent] = useState<ReactNode>(text);
  useEffect(() => {
    if (!html) { setContent(text); return; }
    const doc = new DOMParser().parseFromString(html, "text/html");
    const render = (node: Node, key: number): ReactNode => {
      if (node.nodeType === 3) return node.textContent;
      if (!(node instanceof Element) || ["SCRIPT", "STYLE", "IFRAME", "OBJECT"].includes(node.tagName)) return null;
      if (node.tagName === "BR") return <br key={key} />;
      const children = Array.from(node.childNodes).map(render);
      if (node.tagName === "SPAN" && (node.hasAttribute("data-type") || node.className.includes("mention"))) return <span key={key} className="rounded bg-white/15 px-1 font-medium">{children}</span>;
      return <span key={key}>{children}</span>;
    };
    setContent(Array.from(doc.body.childNodes).map(render));
  }, [html, text]);
  return <div className="whitespace-pre-wrap break-words">{content}</div>;
}
function AnswerText({ text, live, renderMarkdown, onOpenArtifact, onSendPrompt }: { text: string; live: boolean; renderMarkdown?: (text: string) => ReactNode; onOpenArtifact?: NativeTranscriptProps["onOpenArtifact"]; onSendPrompt?: NativeTranscriptProps["onSendPrompt"] }) {
  const markdown = (value: string) => renderMarkdown ? renderMarkdown(value) : <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ a: ({ href, children, node: _node, ...props }) => {
    const own = typeof href === "string" && typeof window !== "undefined" ? rawFileLinkPath(href, window.location.host) : null;
    const external = !own && typeof href === "string" && /^(https?:)?\/\//.test(href);
    return <a href={href} {...props} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})} onClick={event => { if (own && onOpenArtifact) { event.preventDefault(); void onOpenArtifact(own); } }}>{children}</a>;
  }, img: ({ src, alt, node: _node, ...props }) => {
    const image = chatImageSource(typeof src === "string" ? src : "", typeof window !== "undefined" ? window.location.host : "");
    if (!image.src) { return alt ? <span>{alt}</span> : null; }
    const open = image.path && onOpenArtifact ? image.path : null;
    // eslint-disable-next-line @next/next/no-img-element
    const picture = <img {...props} src={image.src} alt={alt ?? ""} className="my-2 block h-auto max-w-full rounded-md border border-[var(--color-border)]" style={{ maxHeight: 480 }} />;
    return open ? <button type="button" aria-label={alt ? `Open ${alt}` : "Open image"} className="block cursor-zoom-in border-0 bg-transparent p-0 text-left" onClick={event => { event.preventDefault(); event.stopPropagation(); void onOpenArtifact?.(open); }}>{picture}</button> : picture;
  } }}>{value}</ReactMarkdown>;
  const withArtifacts = (value: string, keyPrefix: string) => !hasArtifactBlocks(value) ? markdown(value) : <>{splitArtifactBlocks(value).map((piece, index) => piece.type === "artifact"
    ? <ArtifactCard key={`${keyPrefix}-artifact-${index}-${"id" in piece.artifact ? piece.artifact.id : piece.artifact.path}`} artifact={piece.artifact} autoOpen={live} onOpen={onOpenArtifact} />
    : <Fragment key={`${keyPrefix}-text-${index}`}>{markdown(piece.text)}</Fragment>)}</>;
  return <>{splitVisualBlocks(fenceAlignedText(text)).map((piece, index) => piece.type === "visual"
    ? <VisualBlock key={`visual-${index}`} code={piece.code} closed={piece.closed} onSendPrompt={onSendPrompt} />
    : <Fragment key={`piece-${index}`}>{withArtifacts(piece.text, `p${index}`)}</Fragment>)}</>;
}
/**
 * One transcript turn. Memoized so a streaming delta re-renders (and re-parses markdown for) only the turn
 * that changed; the reducer keeps untouched messages by identity. Every prop must be referentially stable
 * between unrelated updates, which is why NativeTranscript passes ref-backed callbacks and a plain html string.
 */
const shallowEqual = (a: object, b: object) => { const ak = Object.keys(a), bk = Object.keys(b); return ak.length === bk.length && ak.every(key => Object.is((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key])); };
/** displayTurns rebuilds merged and re-timed turns every render, so compare message content, not identity. */
const sameTurn = (a: NativeTranscriptProps["state"]["messages"][number], b: NativeTranscriptProps["state"]["messages"][number]) => {
  if (a === b) return true;
  const { segments: as, ...ar } = a, { segments: bs, ...br } = b;
  return shallowEqual(ar, br) && as.length === bs.length && as.every((segment, index) => segment === bs[index] || shallowEqual(segment, bs[index]));
};
const TurnArticle = memo(function TurnArticle({ message, live, sender, userHtml, renderMarkdown, onOpenArtifact, onSendPrompt, onRetry }: {
  message: NativeTranscriptProps["state"]["messages"][number]; live: boolean; sender?: ChatSender; userHtml?: string; renderMarkdown?: (text: string) => ReactNode;
  onOpenArtifact?: NativeTranscriptProps["onOpenArtifact"]; onSendPrompt?: NativeTranscriptProps["onSendPrompt"]; onRetry?: () => void;
}) {
  return <article aria-label={`${message.role} message`} className={message.role === "user" ? "" : "space-y-2 py-3"} data-message-id={message.id} data-settled={!message.pending}>
      {message.role === "user" ? (() => {
        const { attachments, message: body } = parseUserAttachments(message.segments.filter(segment => segment.type !== "tool").map(segment => segment.text).join(""));
        return <div className="flex flex-col items-end gap-1.5 py-2">
          <AttachmentChips attachments={attachments} />
          {(body || !attachments.length) && <div className="flex max-w-full items-end justify-end gap-1.5">
            <div className="max-w-[80%] min-w-0 rounded-2xl rounded-br-sm px-3 py-2 text-sm leading-6 overflow-hidden break-words chat-message-font" style={{ background: "var(--color-user-bubble)", color: "var(--color-user-bubble-text)" }}>
              <UserContent html={attachments.length ? undefined : userHtml} text={body} />
            </div>
            {sender && <SenderAvatar sender={sender} />}
          </div>}
        </div>;
      })() : (() => {
        const blocks = transcriptBlocks(message.segments);
        const answerText = blocks.flatMap(block => block.type === "answer" ? [block.segment.text] : []).join("\n\n").trim();
        return <Fragment key={message.id}>
          {blocks.map((block, index) => {
            const next = blocks[index + 1];
            return block.type === "work"
              ? <WorkBlock key={block.id} work={block.segments} live={live && message.pending && !message.steerBoundary && (index === blocks.length - 1 || block.segments.some(segment => segment.type === "tool" && segment.status === "running"))} answerStartedAt={next?.type === "answer" ? next.segment.startedAt : undefined} />
              : <div key={block.id} data-segment={block.segment.type} className="chat-prose chat-message-font text-sm break-words"><AnswerText text={block.segment.text} live={live && message.pending} renderMarkdown={renderMarkdown} onOpenArtifact={onOpenArtifact} onSendPrompt={onSendPrompt} /></div>;
          })}
          {answerText && !(live && message.pending) && <div><CopyTurnButton text={answerText} /></div>}
        </Fragment>;
      })()}
      {(message.error_surface || message.error) && <ErrorCard error={message.error_surface} message={message.error} partial={message.partial} onRetry={onRetry} />}
    </article>;
}, (prev, next) => sameTurn(prev.message, next.message) && shallowEqual({ ...prev, message: 0 }, { ...next, message: 0 }));
export function NativeTranscript({ state, callbacks, renderMarkdown, userHtml, queuedMessageIds = [], currentUser, onOpenArtifact, onSendPrompt }: NativeTranscriptProps) {
  // Inline callbacks from the parent change identity every render; route them through a ref so memoized turns stay put.
  const latest = useRef({ renderMarkdown, onOpenArtifact, onSendPrompt, onRetry: callbacks.onRetry });
  latest.current = { renderMarkdown, onOpenArtifact, onSendPrompt, onRetry: callbacks.onRetry };
  const stableMarkdown = useCallback((text: string) => latest.current.renderMarkdown!(text), []);
  const stableArtifact = useCallback<NonNullable<NativeTranscriptProps["onOpenArtifact"]>>((...args) => latest.current.onOpenArtifact!(...args), []);
  const stablePrompt = useCallback<NonNullable<NativeTranscriptProps["onSendPrompt"]>>((...args) => latest.current.onSendPrompt!(...args), []);
  const stableRetry = useCallback(() => latest.current.onRetry?.(), []);
  const stable = { renderMarkdown: renderMarkdown ? stableMarkdown : undefined, onOpenArtifact: onOpenArtifact ? stableArtifact : undefined,
    onSendPrompt: onSendPrompt ? stablePrompt : undefined, onRetry: callbacks.onRetry ? stableRetry : undefined };
  // Waiting messages show in the dock above the composer until Hermes reads them or starts their turn.
  const visible = displayTurns(state.messages.filter(message => !queuedMessageIds.includes(message.id)));
  // The judge's "continue" verdict and the continuation prompt it caused are one step: show one line and
  // keep the prompt Hermes sent inside that line's details.
  const turns: typeof visible = [];
  for (const message of visible) {
    const previous = turns.at(-1);
    if (message.notice?.kind === "goal" && !message.localNotice && previous?.localNotice && previous.notice?.kind === "goal" && previous.notice.text.startsWith("Goal turn ")) {
      const prompt = message.notice.details ?? message.segments.map(segment => segment.type === "tool" ? "" : segment.text).join("");
      turns[turns.length - 1] = { ...previous, notice: { ...previous.notice, details: [previous.notice.details, prompt].filter(Boolean).join("\n\n") } };
      continue;
    }
    turns.push(message);
  }
  // Retry re-runs the latest turn, so only the latest failure offers it.
  return <div className="space-y-2 text-sm text-[var(--color-text-primary)]" aria-label="Native Hermes transcript">
    {turns.map((message, index) => message.notice ? <NoticeLine key={message.id} notice={message.notice} onCancel={message.notice.pending ? callbacks.onCancelNotice : undefined} /> : <TurnArticle key={message.id} message={message} live={state.live} sender={message.role === "user" ? message.sender ?? ((message as { source?: string }).source === "durable" ? undefined : currentUser) : undefined} userHtml={userHtml?.(message.id)} renderMarkdown={stable.renderMarkdown} onOpenArtifact={stable.onOpenArtifact} onSendPrompt={stable.onSendPrompt} onRetry={index === turns.length - 1 || turns.slice(index + 1).every(item => item.notice) ? stable.onRetry : undefined} />)}
    <p role="status">{state.pendingRequests.some(request => request.kind === "approval") ? "Waiting for approval" : state.pendingRequests.some(request => request.kind === "clarify") ? "Waiting for your answer" : state.interrupted ? "Interrupted" : ""}</p>
  </div>;
}
