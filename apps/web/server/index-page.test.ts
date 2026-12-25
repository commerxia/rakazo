import { describe, expect, it } from "vitest";
import { publicOrigin, withAbsoluteSocialImage, withDeploymentLinks } from "./index-page";

describe("index page", () => {
  it("names the preview image in full only for a host crawlers can reach", () => {
    const html = '<meta property="og:image" content="/og-image.png" />';
    expect(publicOrigin("localhost:8080")).toBeUndefined();
    expect(withAbsoluteSocialImage(html, publicOrigin("app.example.test")!)).toBe(
      '<meta property="og:image" content="https://app.example.test/og-image.png" />',
    );
  });

  it("writes the deployment's links into one attribute-escaped meta tag", () => {
    const html = "<html><head>\n  <title>Rakazo</title>\n  </head><body></body></html>";
    expect(withDeploymentLinks(html, {})).toBe(html);
    const linked = withDeploymentLinks(html, {
      docs: "https://help.example.test/agents?a=1&b=2",
      changelog: "",
    });
    expect(linked).toContain(
      '<meta name="rakazo-links" content="{&quot;docs&quot;:&quot;https://help.example.test/agents?a=1&amp;b=2&quot;,&quot;changelog&quot;:&quot;&quot;}" />',
    );
    expect(linked).toContain("<title>Rakazo</title>");
  });
});
