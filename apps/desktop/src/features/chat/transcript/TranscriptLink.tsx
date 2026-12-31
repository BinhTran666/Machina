import { Check, Copy, ExternalLink, Globe, Settings } from "lucide-react";
import * as Popover from "radix-ui/popover";
import { useEffect, useRef, useState } from "react";
import { isModKeyPressed, modKeyLabel, shiftKeyLabel } from "../../../design-system/platform-keys";
import { Button, ShortcutKeyCombo } from "../../../design-system/primitives";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { validateSafeLinkUrl } from "./safe-links";

type Preference = "ask" | "system";
const preferenceKey = "machina.linkTarget";
const labels = {
  ask: "Ask every time",
  system: "System Browser",
  browser: "Machina Browser",
} as const;

function preference(): Preference {
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (saved === "system") return saved;
  } catch {
    // reason: when storage is disabled, ask before opening a link.
  }
  return "ask";
}

const row =
  "h-auto min-h-10 w-full shrink flex-wrap justify-start gap-2 px-2 text-base focus-visible:ring-inset";

export function TranscriptLink({ href, label }: { readonly href: string; readonly label: string }) {
  const mail = href.startsWith("mailto:");
  const anchor = useRef<HTMLAnchorElement>(null);
  const timer = useRef<number | undefined>(undefined);
  const [visible, setVisible] = useState(false);
  const [settings, setSettings] = useState(false);
  const [selected, setSelected] = useState<Preference>("ask");
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const pinned = useRef(false);
  const first = useRef<HTMLButtonElement>(null);

  useEffect(() => () => window.clearTimeout(timer.current), []);
  function close() {
    window.clearTimeout(timer.current);
    setVisible(false);
    setSettings(false);
    setCopied(false);
    setError("");
    pinned.current = false;
  }
  function show(pin: boolean) {
    window.clearTimeout(timer.current);
    pinned.current = pin;
    setVisible(true);
    if (pin) first.current?.focus({ preventScroll: true });
  }
  function leave() {
    window.clearTimeout(timer.current);
    if (!pinned.current) timer.current = window.setTimeout(close, 220);
  }
  async function launch(target: "system" | "tab") {
    if (busy) return;
    window.clearTimeout(timer.current);
    pinned.current = true;
    setBusy(true);
    try {
      const link = validateSafeLinkUrl(href);
      if (!link.ok) throw new Error("Invalid link");
      if (isTauri()) {
        if (target !== "system") throw new Error("Browser tabs unavailable");
        await invoke("open_system_link", { href: link.href });
      } else {
        window.open(link.href, "_blank", "noopener,noreferrer");
      }
      close();
    } catch {
      setVisible(true);
      setError("Could not open this link. Copy the address to try it manually.");
    } finally {
      setBusy(false);
    }
  }
  async function copy() {
    try {
      await navigator.clipboard.writeText(href);
      setCopied(true);
      setError("");
    } catch {
      setError("Could not copy. Select the address to copy it manually.");
    }
  }

  return (
    <Popover.Root
      open={visible}
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <Popover.Anchor asChild>
        <a
          ref={anchor}
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          data-transcript-safe-link
          aria-haspopup="dialog"
          aria-expanded={visible}
          className="break-words text-info underline underline-offset-2 outline-none hover:opacity-90 focus-visible:rounded-xs focus-visible:ring-2 focus-visible:ring-focus-ring"
          onPointerEnter={(event) => {
            if (event.pointerType === "touch" || pinned.current) return;
            window.clearTimeout(timer.current);
            timer.current = window.setTimeout(() => show(false), 220);
          }}
          onPointerLeave={leave}
          onAuxClick={(event) => {
            if (event.button === 1) {
              event.preventDefault();
              if (isTauri() || mail) show(true);
              else void launch("tab");
            }
          }}
          onClick={(event) => {
            event.preventDefault();
            const target = isModKeyPressed(event)
              ? event.shiftKey && !mail
                ? "ask"
                : "system"
              : mail
                ? "ask"
                : preference();
            if (target === "ask") show(true);
            else void launch(target);
          }}
        >
          {label}
        </a>
      </Popover.Anchor>
      <Popover.Portal>
        <Popover.Content
          aria-label="Open link"
          side="top"
          align="start"
          sideOffset={5}
          collisionPadding={8}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            if (pinned.current) first.current?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onEscapeKeyDown={() => anchor.current?.focus({ preventScroll: true })}
          onInteractOutside={(event) => {
            if (event.target === anchor.current) event.preventDefault();
          }}
          onPointerEnter={() => window.clearTimeout(timer.current)}
          onPointerLeave={leave}
          onFocusCapture={() => {
            pinned.current = true;
            window.clearTimeout(timer.current);
          }}
          className="z-50 w-[min(26rem,calc(100vw-1rem))] max-h-[var(--radix-popover-content-available-height)] overflow-y-auto rounded-lg border border-line bg-canvas text-fg shadow-floating"
        >
          <div className="flex items-center gap-1 border-b border-line-subtle px-2 py-1.5">
            <span
              dir="ltr"
              className="max-h-24 min-w-0 flex-1 overflow-auto px-1 font-mono text-sm leading-5 text-fg-muted select-text break-all"
            >
              {href}
            </span>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={copied ? "Copied" : "Copy link"}
              title={copied ? "Copied" : "Copy link"}
              onClick={() => void copy()}
            >
              {copied ? <Check /> : <Copy />}
            </Button>
            {!mail && (
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Link settings"
                title="Link settings"
                aria-expanded={settings}
                onClick={() => {
                  setSelected(preference());
                  setSettings(!settings);
                }}
              >
                <Settings />
              </Button>
            )}
          </div>
          <div className="p-1">
            {settings ? (
              <>
                <div className="px-2 py-1 text-xs text-fg-muted">On click</div>
                {(["ask", "system"] as const).map((target) => (
                  <Button
                    key={target}
                    variant="ghost"
                    aria-pressed={selected === target}
                    className={row}
                    onClick={() => {
                      try {
                        localStorage.setItem(preferenceKey, target);
                        setSettings(false);
                        setError("");
                      } catch {
                        setError("Could not save link settings.");
                      }
                    }}
                  >
                    {labels[target]}
                    {selected === target && <Check className="ml-auto" />}
                  </Button>
                ))}
              </>
            ) : (
              <>
                <Button
                  ref={first}
                  disabled={busy}
                  variant="ghost"
                  className={row}
                  onClick={() => void launch("system")}
                >
                  <ExternalLink />
                  {mail ? "Mail app" : labels.system}
                  <ShortcutKeyCombo
                    className="ml-auto [&_kbd]:font-sans [&_kbd]:py-1"
                    keys={[modKeyLabel(), "Click"]}
                  />
                </Button>
                {!mail && (
                  <>
                    <Button
                      disabled
                      title="In-app browsing is not available yet"
                      variant="ghost"
                      className={row}
                    >
                      <Globe />
                      {labels.browser}
                      <ShortcutKeyCombo
                        className="ml-auto [&_kbd]:font-sans [&_kbd]:py-1"
                        keys={[shiftKeyLabel(), modKeyLabel(), "Click"]}
                      />
                    </Button>
                    <Button
                      disabled={busy || isTauri()}
                      variant="ghost"
                      className={row}
                      onClick={() => void launch("tab")}
                    >
                      Open in new tab
                    </Button>
                  </>
                )}
              </>
            )}
            {error && (
              <div role="alert" className="px-2 py-1 text-xs text-error">
                {error}
              </div>
            )}
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
