import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { STOCK_BRANDING } from "../runtime/deployment-branding.js";
import {
  BUILTIN_AGENT_SKILLS,
  builtinAgentSkills,
  helpDocsTrusted,
  helpSkillName,
  RAKAZO_DOCS_URLS,
} from "./builtin-skills.prompt.js";

const repoFile = (path: string) => new URL(`../../../../${path}`, import.meta.url);
const publishedSlugs = [
  ...readFileSync(repoFile("apps/www/src/docs.ts"), "utf8").matchAll(/slug: "([\w-]+)"/g),
].map((match) => match[1]);
const CHANGELOG_URL = "https://rakazo.com/changelog.md";

describe("Rakazo skill", () => {
  it("links only to published docs pages", () => {
    const skill = BUILTIN_AGENT_SKILLS.find((s) => s.name === "Rakazo")!;
    const urls = [...skill.content.matchAll(/https?:\/\/\S+/g)].map((match) => match[0]);
    expect(urls).toEqual(RAKAZO_DOCS_URLS);
    for (const url of urls.filter((url) => url !== CHANGELOG_URL)) {
      const slug =
        url === "https://rakazo.com/docs.md"
          ? publishedSlugs[0]
          : /^https:\/\/rakazo\.com\/docs\/([\w-]+)\.md$/.exec(url)?.[1];
      expect(publishedSlugs, url).toContain(slug);
      expect(existsSync(repoFile(`docs/${slug}.md`)), url).toBe(true);
    }
  });

  it("links the release notes the site serves from the repository's changelog", () => {
    expect(RAKAZO_DOCS_URLS).toContain(CHANGELOG_URL);
    // The route must serve the repository's own changelog, not a copy of it.
    expect(readFileSync(repoFile("apps/www/src/pages/changelog.md.ts"), "utf8")).toContain(
      'getCollection("changelog")',
    );
    // The collection reads the repository's own changelog, so there is no second copy.
    expect(readFileSync(repoFile("apps/www/src/content.config.ts"), "utf8")).toContain(
      'new URL("../../../CHANGELOG.md", import.meta.url)',
    );
  });
});

describe("help skill of a renamed deployment", () => {
  const jefa = {
    productName: "JEFA",
    renamed: true,
    links: { docs: "https://www.hirejefa.com/nosotros/ayuda/agentes" },
  };

  it("names the product, sends the bot to its help pages and lists no Rakazo URL", () => {
    const skills = builtinAgentSkills(jefa);
    expect(skills.map((skill) => skill.name)).toEqual(["Grill Me", "JEFA"]);
    const skill = skills.find((s) => s.name === "JEFA")!;
    expect(skill.description.length).toBeLessThanOrEqual(72);
    expect(skill.content).toContain(
      "JEFA's help pages live at https://www.hirejefa.com/nosotros/ayuda/agentes",
    );
    expect(skill.content).toContain("web_fetch");
    expect(skill.content).toContain("Never cite rakazo.com");
    expect(skill.content).not.toMatch(/https?:\/\/rakazo\.com/);
    expect(skill.content).not.toContain("github.com/elie222");
    expect(helpSkillName(jefa)).toBe("JEFA");
  });

  it("keeps the stock Rakazo skill without a docs link, whatever the product is called", () => {
    expect(builtinAgentSkills(STOCK_BRANDING)).toEqual(BUILTIN_AGENT_SKILLS);
    const renamedOnly = { productName: "JEFA", renamed: true, links: {} };
    expect(builtinAgentSkills(renamedOnly)).toEqual(BUILTIN_AGENT_SKILLS);
    expect(helpSkillName(renamedOnly)).toBe("Rakazo");
  });

  it("trusts fetches of the deployment's help pages only, without query or fragment", () => {
    expect(helpDocsTrusted("https://www.hirejefa.com/nosotros/ayuda/agentes", jefa)).toBe(true);
    expect(helpDocsTrusted("https://www.hirejefa.com/nosotros/ayuda/agentes/", jefa)).toBe(true);
    expect(
      helpDocsTrusted("https://www.hirejefa.com/nosotros/ayuda/agentes/iniciar-sesion", jefa),
    ).toBe(true);
    expect(helpDocsTrusted("https://www.hirejefa.com/nosotros/ayuda/agentes?x=1", jefa)).toBe(
      false,
    );
    expect(helpDocsTrusted("https://www.hirejefa.com/nosotros/ayuda/agentesx", jefa)).toBe(false);
    expect(helpDocsTrusted("https://www.hirejefa.com/", jefa)).toBe(false);
    expect(helpDocsTrusted("https://rakazo.com/docs.md", jefa)).toBe(false);
    expect(helpDocsTrusted("https://rakazo.com/docs.md", STOCK_BRANDING)).toBe(true);
    expect(helpDocsTrusted("https://rakazo.com/docs.md?x=1", STOCK_BRANDING)).toBe(false);
  });
});
