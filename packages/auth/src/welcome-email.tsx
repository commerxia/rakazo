/** @jsxRuntime automatic */
import type { TransactionalEmail } from "@rakazo/adapter-kit";
import type { DeploymentLinkKey } from "@rakazo/contracts";
import { ANDROID_APP_STORE_URL, IOS_APP_STORE_URL } from "@rakazo/contracts";
import type { ReactNode } from "react";
import { Fragment } from "react";
import { Link, Text } from "react-email";
import { emailBranding, emailText, greeting, linkStyle, message, withNodes } from "./email.js";
import { emailCopy } from "./email-copy/deployment-copy.js";

const APPS: ReadonlyArray<readonly [platform: string, key: DeploymentLinkKey, url: string]> = [
  ["iPhone", "appIos", IOS_APP_STORE_URL],
  ["Android", "appAndroid", ANDROID_APP_STORE_URL],
  ["Mac", "downloadMac", "https://rakazo.com/api/download?platform=mac"],
  ["Windows", "downloadWindows", "https://rakazo.com/api/download?platform=windows"],
  ["Linux", "downloadLinux", "https://rakazo.com/api/download?platform=linux"],
];
const COMMUNITY_URL = "https://discord.gg/RWwKa2Sn7h";
const REPOSITORY_URL = "https://github.com/elie222/rakazo";
const HEADER_IMAGE_URL = "https://rakazo.com/email/welcome.jpg";

const stepStyle = { margin: "20px 0 4px" };

/**
 * JEFA fork: the links the welcome email shows. Stock Rakazo keeps every block. Once an operator
 * names the product, a block shows only when they configured its link (RAKAZO_LINKS_JSON); "" or
 * an unset key hides it, so a renamed deployment never sends people to Rakazo's stores or chat.
 */
export function welcomeEmailLinks(): {
  apps: ReadonlyArray<readonly [platform: string, url: string]>;
  community: string | null;
  star: string | null;
  image: { src: string; alt: string } | null;
} {
  const { productName, renamed, links } = emailBranding();
  const pick = (key: DeploymentLinkKey, stock: string): string | null => {
    const value = links[key];
    if (value) return value;
    return value === undefined && !renamed ? stock : null;
  };
  return {
    apps: APPS.flatMap(([platform, key, stock]) => {
      const url = pick(key, stock);
      return url ? [[platform, url] as const] : [];
    }),
    community: pick("community", COMMUNITY_URL),
    // There is no key for the repository: a renamed product never asks for a star.
    star: renamed ? null : REPOSITORY_URL,
    image: (() => {
      const src = pick("emailHeaderImage", HEADER_IMAGE_URL);
      return src ? { src, alt: productName } : null;
    })(),
  };
}

export function welcomeEmail(
  user: { email: string; name: string },
  unsubscribeUrl: string,
  locale = "en",
): Promise<TransactionalEmail> {
  const say = emailText(locale);
  const copy = emailCopy("welcome", locale);
  const shown = welcomeEmailLinks();
  const apps = new Map(shown.apps);
  const steps: Array<{ title: string; body: ReactNode }> = [];
  if (apps.size) {
    steps.push({
      title: copy("appsTitle"),
      body: withNodes(copy("apps"), {
        // The language's own list ("A, B, and C", "A, B y C"), with each app a link.
        platforms: new Intl.ListFormat(locale, { type: "conjunction" })
          .formatToParts([...apps.keys()])
          .map((part, index) =>
            part.type === "element" ? (
              <Link key={part.value} href={apps.get(part.value)} style={linkStyle}>
                {part.value}
              </Link>
            ) : (
              <span key={`${index}${part.value}`}>{part.value}</span>
            ),
          ),
      }),
    });
  }
  if (shown.community) {
    steps.push({
      title: copy("communityTitle"),
      body: withNodes(copy("community"), {
        discord: (
          <Link href={shown.community} style={linkStyle}>
            Discord
          </Link>
        ),
      }),
    });
  }
  if (shown.star) {
    steps.push({
      title: copy("starTitle"),
      body: withNodes(copy("star"), {
        star: (
          <Link href={shown.star} style={linkStyle}>
            {copy("starLink")}
          </Link>
        ),
      }),
    });
  }
  return message(
    user.email,
    locale,
    copy("subject"),
    <>
      <Text>{greeting(say, user.name)}</Text>
      <Text>{copy("intro")}</Text>
      {steps.map((step, index) => (
        <Fragment key={step.title}>
          <Text style={stepStyle}>
            <strong>{`${index + 1}. ${step.title}`}</strong>
          </Text>
          <Text style={{ marginTop: 0 }}>{step.body}</Text>
        </Fragment>
      ))}
      <Text style={{ marginTop: "28px" }}>{copy("closing")}</Text>
      <Text>{copy("signature")}</Text>
    </>,
    unsubscribeUrl,
    shown.image ?? undefined,
  );
}
