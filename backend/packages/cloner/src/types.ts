export interface ClonerOptions {
  url: string;
  out: string;
  maxPages: number;
  depth: number;
  ignoreRobots: boolean;
  concurrency: number;
  verbose?: boolean;
  /** Scale "Select all pages": same-origin crawl with high page/depth budget. */
  fullSite?: boolean;
  /**
   * Clone exactly these same-origin pages (the user's picked list): no link following,
   * no sitemap seeding. `url` must be one of them.
   */
  pages?: string[];
}

export interface ArtifactWrittenEvent {
  relPath: string;
  absPath: string;
  kind: 'page' | 'route-map' | 'manifest' | 'asset';
}

export interface NetworkEntry {
  method: string;
  url: string;
  postData: string | null;
  status: number;
  contentType: string;
  body: string | null;
}

export interface AssetEntry {
  originalUrl: string;
  localPath: string;  // relative to generated public dir
}

export interface PageRecord {
  url: string;
  route: string;   // pathname e.g. "/about"
  html: string;    // rewritten HTML
  /** The site's original server response — what its JS hydrates from (interactive preview). */
  serverHtml?: string;
  /** Top-viewport PNG of the live page at capture time (preview-mode choice; not persisted). */
  liveScreenshot?: Buffer;
  assets: AssetEntry[];
  network: NetworkEntry[];
  failedAssets?: string[]; // URLs that could not be saved locally
  /** Per-URL failure reason: budget | http_status | timeout | too_large | error */
  failedAssetReasons?: Record<string, string>;
}

export interface Manifest {
  targetOrigin: string;
  /** Sibling hosts that redirect to targetOrigin (same pages under another host name). */
  aliasHosts?: string[];
  capturedAt: string;
  pages: PageRecord[];
}

export interface ApiRouteSpec {
  method: string;
  path: string;       // Next.js style e.g. /api/users/[id]
  fixtureKey: string; // filesystem-safe key
  sampleRequest: Record<string, unknown> | null;
  responses: Array<{ status: number; contentType: string; body: unknown }>;
  looksLikeForm: boolean;
  inferredFields: string[];
  isGraphQL?: boolean;
  graphQLOperation?: string;
}
