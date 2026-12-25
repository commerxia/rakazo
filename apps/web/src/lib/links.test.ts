// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { link, linkOr, linkOrHide } from "./links";

function setLinks(json: string | null) {
  document.querySelector('meta[name="rakazo-links"]')?.remove();
  if (json === null) return;
  const meta = document.createElement("meta");
  meta.setAttribute("name", "rakazo-links");
  meta.setAttribute("content", json);
  document.head.appendChild(meta);
}

afterEach(() => setLinks(null));

describe("deployment links", () => {
  it("keeps the stock links when the server set none", () => {
    expect(link("docs")).toBeNull();
    expect(linkOr("changelog", "https://rakazo.com/changelog/")).toBe(
      "https://rakazo.com/changelog/",
    );
    expect(linkOrHide("appIos", "https://apps.apple.com/x")).toBe("https://apps.apple.com/x");
  });

  it("reads the meta tag, hides on empty, and falls back to docs where it cannot hide", () => {
    setLinks(
      JSON.stringify({
        docs: "https://help.example.test/agents",
        changelog: "",
        appIos: "",
        support: "mailto:help@example.test",
      }),
    );
    expect(link("docs")).toBe("https://help.example.test/agents");
    expect(link("changelog")).toBe("");
    expect(linkOr("changelog", "https://rakazo.com/changelog/")).toBe(
      "https://help.example.test/agents",
    );
    expect(linkOrHide("appIos", "https://apps.apple.com/x")).toBeNull();
    expect(linkOrHide("appAndroid", "https://play.google.com/x")).toBe("https://play.google.com/x");
    expect(linkOr("support", "support@rakazo.com")).toBe("mailto:help@example.test");
  });

  it("ignores links that are not https and re-reads when the tag changes", () => {
    setLinks(JSON.stringify({ docs: "http://help.example.test", changelog: "javascript:1" }));
    expect(link("docs")).toBeNull();
    expect(link("changelog")).toBeNull();
    setLinks("{not json");
    expect(link("docs")).toBeNull();
    setLinks(JSON.stringify({ docs: "https://help.example.test" }));
    expect(link("docs")).toBe("https://help.example.test");
  });
});
