import { Trans, useLingui } from "@lingui/react/macro";
import { Button, buttonVariants, FormActions, toast } from "@rakazo/ui-web";
import { Star } from "lucide-react";

// Separate keys so a count written by another tab can never undo a dismissal.
export const STAR_PROMPT_SENT_KEY = "rakazo.githubStarPrompt.sent";
export const STAR_PROMPT_DISMISSED_KEY = "rakazo.githubStarPrompt.dismissed";
const REPOSITORY_URL = "https://github.com/elie222/rakazo";

/**
 * JEFA: a managed deployment points the prompt at its own review or feedback page through the
 * `rakazo-rate-prompt-url` meta tag the web server injects; without one, and when the product is
 * renamed, the GitHub ask is hidden.
 */
function ratePrompt(): { url: string; external: boolean } | null {
  if (typeof document === "undefined") return { url: REPOSITORY_URL, external: false };
  const url = document
    .querySelector('meta[name="rakazo-rate-prompt-url"]')
    ?.getAttribute("content")
    ?.trim();
  if (url) return { url, external: true };
  const renamed = document
    .querySelector('meta[name="rakazo-product-name"]')
    ?.getAttribute("content")
    ?.trim();
  return renamed ? null : { url: REPOSITORY_URL, external: false };
}
const MESSAGES_BEFORE_ASKING = 5;
const TOAST_ID = "github-star-prompt";

let shownThisSession = false;

function dismiss() {
  try {
    localStorage.setItem(STAR_PROMPT_DISMISSED_KEY, "1");
  } catch {}
}

/** Counts a sent message and, after five, asks once for a GitHub star until dismissed. */
export function recordMessageSent(): void {
  if (shownThisSession) return;
  const target = ratePrompt();
  if (!target) return;
  try {
    if (localStorage.getItem(STAR_PROMPT_DISMISSED_KEY) !== null) return;
    const sent = (Number(localStorage.getItem(STAR_PROMPT_SENT_KEY)) || 0) + 1;
    localStorage.setItem(STAR_PROMPT_SENT_KEY, String(sent));
    if (sent <= MESSAGES_BEFORE_ASKING) return;
  } catch {
    // Storage that cannot be written could not keep a dismissal, so never ask.
    return;
  }
  shownThisSession = true;
  toast.custom(() => <GitHubStarPrompt target={target} />, {
    id: TOAST_ID,
    // The default bottom-right corner covers the composer.
    position: "top-right",
    duration: Number.POSITIVE_INFINITY,
    onDismiss: dismiss,
  });
}

export function resetStarPromptSessionForTests() {
  shownThisSession = false;
}

function GitHubStarPrompt({ target }: { target: { url: string; external: boolean } }) {
  const { t } = useLingui();
  const label = target.external ? t`Leave a review` : t`Star on GitHub`;
  // Every close path saves the dismissal, so the prompt never returns.
  const close = () => {
    dismiss();
    toast.dismiss(TOAST_ID);
  };
  return (
    <aside
      aria-label={label}
      className="w-full rounded-xl border border-warning bg-popover p-3 text-popover-foreground shadow-lg"
    >
      <p className="flex items-center gap-2 text-body font-medium">
        <Star aria-hidden className="size-4 fill-current text-warning" strokeWidth={1.75} />
        <Trans>Enjoying Rakazo?</Trans>
      </p>
      <FormActions className="mt-3">
        <Button variant="ghost" onClick={close}>
          <Trans>Not now</Trans>
        </Button>
        <a
          className={buttonVariants()}
          href={target.url}
          target="_blank"
          rel="noreferrer"
          onClick={close}
        >
          {label}
        </a>
      </FormActions>
    </aside>
  );
}
