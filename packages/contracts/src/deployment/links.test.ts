import { describe, expect, it } from "vitest";
import {
  deploymentLinkOr,
  deploymentLinkOrHide,
  deploymentLinksFromEnv,
  parseDeploymentLinks,
  parseDeploymentLinksLenient,
} from "./links.js";

describe("deployment links", () => {
  it("reads known keys, trimming, and treats an unset value as no links", () => {
    expect(parseDeploymentLinks(undefined)).toEqual({});
    expect(parseDeploymentLinks("  ")).toEqual({});
    expect(
      deploymentLinksFromEnv({
        RAKAZO_LINKS_JSON:
          '{"docs":" https://help.example.test/agents ","support":"mailto:help@example.test","appIos":""}',
      }),
    ).toEqual({
      docs: "https://help.example.test/agents",
      support: "mailto:help@example.test",
      appIos: "",
    });
  });

  it("refuses anything that is not an object of known keys with https, mailto or empty values", () => {
    expect(() => parseDeploymentLinks("not json")).toThrow(
      "RAKAZO_LINKS_JSON must be a JSON object",
    );
    expect(() => parseDeploymentLinks('["https://a.test"]')).toThrow("must be a JSON object");
    expect(() => parseDeploymentLinks('{"blog":"https://a.test"}')).toThrow('unknown key "blog"');
    expect(() => parseDeploymentLinks('{"docs":1}')).toThrow('"docs" must be a string');
    expect(() => parseDeploymentLinks('{"docs":"http://a.test"}')).toThrow(
      '"docs" must be an https: URL or "" to hide it',
    );
    expect(() => parseDeploymentLinks('{"docs":"javascript:alert(1)"}')).toThrow("https: URL");
    expect(() => parseDeploymentLinks('{"docs":"mailto:a@b.test"}')).toThrow("https: URL");
    expect(() => parseDeploymentLinks('{"support":"mailto:nobody"}')).toThrow("mailto: address");
  });

  it("drops bad entries instead of throwing when read in the browser", () => {
    expect(parseDeploymentLinksLenient(null)).toEqual({});
    expect(parseDeploymentLinksLenient("{")).toEqual({});
    expect(
      parseDeploymentLinksLenient(
        '{"docs":"https://a.test","blog":"https://b.test","changelog":"http://c.test","feedback":""}',
      ),
    ).toEqual({ docs: "https://a.test", feedback: "" });
  });

  it("falls back to the stock link when unset and to the docs home when hidden", () => {
    const links = { docs: "https://help.test", changelog: "" };
    expect(deploymentLinkOr(links, "docsMeetings", "https://rakazo.com/x")).toBe(
      "https://rakazo.com/x",
    );
    expect(deploymentLinkOr(links, "changelog", "https://rakazo.com/changelog/")).toBe(
      "https://help.test",
    );
    expect(deploymentLinkOr({ changelog: "" }, "changelog", "https://rakazo.com/changelog/")).toBe(
      "https://rakazo.com/changelog/",
    );
    expect(deploymentLinkOrHide(links, "changelog", "https://rakazo.com/changelog/")).toBeNull();
    expect(deploymentLinkOrHide(links, "docs", "https://rakazo.com/docs")).toBe(
      "https://help.test",
    );
    expect(deploymentLinkOrHide({}, "docs", "https://rakazo.com/docs")).toBe(
      "https://rakazo.com/docs",
    );
  });
});
