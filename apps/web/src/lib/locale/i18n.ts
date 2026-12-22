import { i18n } from "@lingui/core";
import { desktopBridge } from "../platform/desktop";
import { importChunk } from "../platform/preload-recovery";
import { applyUiDirection } from "./apply-ui-direction";
import type { UiLocale } from "./ui-locale";
import { persistUiLocale, resolveUiLocale } from "./ui-locale";

export { i18n };

type CatalogMessages = Parameters<typeof i18n.load>[1];
type CatalogModule = { messages: CatalogMessages };
type CatalogLoader = () => Promise<CatalogModule>;

const defaultCatalogLoaders: Record<UiLocale, CatalogLoader> = {
  en: () => import("@rakazo/i18n/locales/en/messages.po") as Promise<CatalogModule>,
  de: () => import("@rakazo/i18n/locales/de/messages.po") as Promise<CatalogModule>,
  ko: () => import("@rakazo/i18n/locales/ko/messages.po") as Promise<CatalogModule>,
  tr: () => import("@rakazo/i18n/locales/tr/messages.po") as Promise<CatalogModule>,
  hi: () => import("@rakazo/i18n/locales/hi/messages.po") as Promise<CatalogModule>,
  "pt-BR": () => import("@rakazo/i18n/locales/pt-BR/messages.po") as Promise<CatalogModule>,
  "zh-TW": () => import("@rakazo/i18n/locales/zh-TW/messages.po") as Promise<CatalogModule>,
  "zh-CN": () => import("@rakazo/i18n/locales/zh-CN/messages.po") as Promise<CatalogModule>,
  es: () => import("@rakazo/i18n/locales/es/messages.po") as Promise<CatalogModule>,
  ru: () => import("@rakazo/i18n/locales/ru/messages.po") as Promise<CatalogModule>,
  fr: () => import("@rakazo/i18n/locales/fr/messages.po") as Promise<CatalogModule>,
  ar: () => import("@rakazo/i18n/locales/ar/messages.po") as Promise<CatalogModule>,
  he: () => import("@rakazo/i18n/locales/he/messages.po") as Promise<CatalogModule>,
  id: () => import("@rakazo/i18n/locales/id/messages.po") as Promise<CatalogModule>,
  it: () => import("@rakazo/i18n/locales/it/messages.po") as Promise<CatalogModule>,
  nl: () => import("@rakazo/i18n/locales/nl/messages.po") as Promise<CatalogModule>,
  ja: () => import("@rakazo/i18n/locales/ja/messages.po") as Promise<CatalogModule>,
  pl: () => import("@rakazo/i18n/locales/pl/messages.po") as Promise<CatalogModule>,
  th: () => import("@rakazo/i18n/locales/th/messages.po") as Promise<CatalogModule>,
  uk: () => import("@rakazo/i18n/locales/uk/messages.po") as Promise<CatalogModule>,
  vi: () => import("@rakazo/i18n/locales/vi/messages.po") as Promise<CatalogModule>,
};

let catalogLoaders: Record<UiLocale, CatalogLoader> = defaultCatalogLoaders;
let activeLocale: UiLocale | null = null;
let activationGeneration = 0;

/** Test-only: replace catalog loaders (restore with `null`). */
export function setCatalogLoadersForTests(loaders: Record<UiLocale, CatalogLoader> | null): void {
  catalogLoaders = loaders ?? defaultCatalogLoaders;
  activeLocale = null;
  activationGeneration = 0;
}

export function getActiveUiLocale(): UiLocale {
  return activeLocale ?? resolveUiLocale();
}

async function loadCatalog(locale: UiLocale): Promise<CatalogMessages> {
  const { messages } = await importChunk(catalogLoaders[locale]);
  return messages;
}

/** JEFA fork: the server names the product in a meta tag; the catalogs say "Rakazo" everywhere. */
function productName(): string | null {
  if (typeof document === "undefined") return null;
  const name = document.querySelector('meta[name="rakazo-product-name"]')?.getAttribute("content")?.trim();
  return name && name !== "Rakazo" ? name : null;
}

function renameProduct(value: unknown, name: string): unknown {
  if (typeof value === "string") return value.includes("Rakazo") ? value.replaceAll("Rakazo", name) : value;
  if (Array.isArray(value)) return value.map((item) => renameProduct(item, name));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) out[key] = renameProduct(item, name);
    return out;
  }
  return value;
}

function activateLoaded(locale: UiLocale, messages: CatalogMessages): UiLocale {
  const name = productName();
  i18n.load(locale, name ? (renameProduct(messages, name) as CatalogMessages) : messages);
  i18n.activate(locale);
  activeLocale = locale;
  applyUiDirection(locale);
  // The desktop app's own menus, dialogs and setup window follow the language chosen here.
  void desktopBridge()
    ?.locale?.set(locale)
    .catch(() => undefined);
  return locale;
}

/**
 * Load and activate a locale. Concurrent calls: only the latest selection wins.
 * If the preferred catalog fails, falls back to English (then empty English).
 */
export async function activateUiLocale(locale: UiLocale): Promise<UiLocale> {
  // Bump first so a later "already active" selection cancels in-flight loads.
  const generation = ++activationGeneration;
  const isCurrent = () => generation === activationGeneration;

  if (activeLocale === locale && i18n.locale === locale) return locale;

  try {
    const messages = await loadCatalog(locale);
    if (!isCurrent()) return getActiveUiLocale();
    return activateLoaded(locale, messages);
  } catch {
    if (!isCurrent()) return getActiveUiLocale();
    if (locale !== "en") {
      try {
        const messages = await loadCatalog("en");
        if (!isCurrent()) return getActiveUiLocale();
        return activateLoaded("en", messages);
      } catch {
        // Continue to empty English below.
      }
    }
    if (!isCurrent()) return getActiveUiLocale();
    return activateLoaded("en", {});
  }
}

/** Resolve preferred locale and load only that catalog. */
export async function bootstrapI18n(preferred: UiLocale = resolveUiLocale()): Promise<UiLocale> {
  return activateUiLocale(preferred);
}

export async function setUiLocale(locale: UiLocale): Promise<UiLocale> {
  persistUiLocale(locale);
  // The chosen language stays stored even when its catalog cannot load right now: a failed chunk
  // is transient, and rewriting storage to the fallback would lose the choice for good.
  return activateUiLocale(locale);
}
