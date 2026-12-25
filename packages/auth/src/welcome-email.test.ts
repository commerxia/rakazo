import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setEmailLinks, setEmailProductName } from "./email.js";
import { writeEmailCopyDir } from "./email-copy/email-copy.test-support.js";
import { welcomeEmail, welcomeEmailLinks } from "./welcome-email.js";

const copyDir = writeEmailCopyDir({ welcome: true });
const user = { id: "user-1", email: "ana@example.test", name: "Ana" };
const unsubscribe = "https://app.example.test/u";

beforeEach(() => {
  vi.stubEnv("EMAIL_COPY_DIR", copyDir);
});
afterEach(() => {
  setEmailProductName(undefined);
  setEmailLinks(undefined);
});

describe("welcome email links", () => {
  it("keeps every Rakazo block when no product name is set", async () => {
    const shown = welcomeEmailLinks();
    expect(shown.apps.map(([platform]) => platform)).toEqual([
      "iPhone",
      "Android",
      "Mac",
      "Windows",
      "Linux",
    ]);
    expect(shown.community).toBe("https://discord.gg/RWwKa2Sn7h");
    expect(shown.star).toBe("https://github.com/elie222/rakazo");
    expect(shown.image).toEqual({ src: "https://rakazo.com/email/welcome.jpg", alt: "Rakazo" });
    const email = await welcomeEmail(user, unsubscribe);
    expect(email.text).toContain("1. ");
    expect(email.text).toContain("3. ");
    expect(email.html).toContain("https://apps.apple.com/");
    expect(email.html).toContain("https://rakazo.com/email/welcome.jpg");
  });

  it("hides every block an operator did not link once the product is renamed", async () => {
    setEmailProductName("JEFA");
    const shown = welcomeEmailLinks();
    expect(shown).toEqual({ apps: [], community: null, star: null, image: null });
    const email = await welcomeEmail(user, unsubscribe);
    expect(email.html).not.toContain("rakazo.com");
    expect(email.html).not.toContain("apps.apple.com");
    expect(email.html).not.toContain("discord.gg");
    expect(email.html).not.toContain("github.com/elie222");
    expect(email.text).not.toContain("1. ");
    expect(email.text).toContain("Hi Ana,");
  });

  it("shows only the blocks whose links the operator configured, numbered in order", async () => {
    setEmailProductName("JEFA");
    setEmailLinks({
      appIos: "https://apps.apple.com/app/jefa/id1",
      appAndroid: "",
      community: "https://community.example.test",
      emailHeaderImage: "https://cdn.example.test/welcome.jpg",
    });
    const shown = welcomeEmailLinks();
    expect(shown.apps).toEqual([["iPhone", "https://apps.apple.com/app/jefa/id1"]]);
    expect(shown.community).toBe("https://community.example.test");
    expect(shown.star).toBeNull();
    expect(shown.image).toEqual({ src: "https://cdn.example.test/welcome.jpg", alt: "JEFA" });
    const email = await welcomeEmail(user, unsubscribe);
    expect(email.text).toContain("1. ");
    expect(email.text).toContain("2. ");
    expect(email.text).not.toContain("3. ");
    expect(email.html).toContain("https://community.example.test");
    expect(email.html).not.toContain("play.google.com");
  });

  it("lets a stock deployment hide one block with an empty link", () => {
    setEmailLinks({ community: "", downloadLinux: "" });
    const shown = welcomeEmailLinks();
    expect(shown.community).toBeNull();
    expect(shown.apps.map(([platform]) => platform)).toEqual([
      "iPhone",
      "Android",
      "Mac",
      "Windows",
    ]);
    expect(shown.star).toBe("https://github.com/elie222/rakazo");
  });
});
