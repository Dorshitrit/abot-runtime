export type DiscoveryCandidate = Readonly<{
  url: string;
  title: string;
  kind: "page" | "feed" | "sitemap";
  publishedAt?: string;
  updatedAt?: string;
  text?: string;
}>;

export type LightDocument = Readonly<{
  canonicalUrl: string;
  title: string;
  text: string;
  kind: "page" | "feed" | "sitemap";
  links: readonly DiscoveryCandidate[];
  /** Visible anchors eligible as leads. Catalog crawler links are never evidence. */
  lookupLinks?: readonly DiscoveryCandidate[];
  publishedAt?: string;
  updatedAt?: string;
  partial: boolean;
  noIndex?: boolean;
}>;
