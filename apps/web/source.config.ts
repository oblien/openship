import { defineDocs, defineConfig, frontmatterSchema } from "fumadocs-mdx/config";
import { z } from "zod";
import { remarkSearchCards } from "./src/lib/docs-search";

export const docs = defineDocs({
  dir: "content/docs",
  docs: {
    postprocess: {
      includeProcessedMarkdown: {
        mdxAsPlaceholder: ["Card", "Cards", "DocsScreenshot", "MemoryBudget"],
      },
    },
  },
});

export const resources = defineDocs({
  dir: "content/resources",
  docs: {
    postprocess: { includeProcessedMarkdown: true },
    schema: frontmatterSchema.extend({
      date: z.string().optional(),
      category: z.string().optional(),
      author: z.string().optional(),
      imageAlt: z.string().min(1),
      featured: z.boolean().optional(),
    }),
  },
});

export default defineConfig({
  mdxOptions: {
    remarkPlugins: [remarkSearchCards],
    // Keep public image URLs in Markdown. Fumadocs still measures the local files for HTML.
    remarkImageOptions: { useImport: false, external: false },
    rehypeCodeOptions: {
      themes: { light: "github-light-high-contrast", dark: "github-dark-high-contrast" },
    },
  },
});
