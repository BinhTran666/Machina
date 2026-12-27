const LONG_REGRESSION_MESSAGES = Array.from({ length: 40 }, (_, index) => ({
  id: `msg-${index + 1}`,
  role: index % 2 === 0 ? "Assistant" : "You",
  text: `Message ${index + 1}: Checking bounded flex slot height so a long transcript scrolls internally without pushing the composer Send button below the visible viewport.`,
}));

export function TallChatStandIn({
  worktreeId,
  sessionId,
}: {
  readonly worktreeId: string;
  readonly sessionId: string;
}) {
  return (
    <div
      data-slot="tall-chat-stand-in"
      className="flex h-full min-h-0 flex-col overflow-hidden bg-canvas text-fg"
    >
      <div
        data-slot="tall-chat-transcript"
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto overflow-x-hidden p-4"
      >
        <p className="font-mono text-xs text-fg-muted">{`${worktreeId}/${sessionId}`}</p>
        {LONG_REGRESSION_MESSAGES.map((item) => (
          <div
            key={item.id}
            className="rounded-md border border-line-subtle bg-surface px-3 py-2 text-xs"
          >
            <div className="font-semibold text-fg">{item.role}</div>
            <p className="m-0 text-fg-muted">{item.text}</p>
          </div>
        ))}
      </div>
      <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line-subtle bg-surface px-3 py-2">
        <span className="text-xs text-fg-muted">Pinned composer</span>
        <button
          type="button"
          data-slot="tall-chat-send"
          className="rounded-md bg-accent px-3 py-1 text-xs font-semibold text-accent-fg"
        >
          Send
        </button>
      </div>
    </div>
  );
}
