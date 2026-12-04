#!/usr/bin/env node
import { program } from 'commander';
import { resolve } from 'path';
import { logger } from './logger.js';
import { runClone } from './runClone.js';
import { startServer } from './_server.js';

program
  .name('cloner')
  .description('CLONYFY: captures JS-heavy sites and generates a Next.js full-stack clone')
  .version('0.1.0');

program
  .command('clone <url>')
  .description('Clone a website')
  .option('-o, --out <dir>', 'Output directory', './output/site')
  .option('-m, --max-pages <n>', 'Max pages to crawl', '50')
  .option('-d, --depth <n>', 'Max link depth', '3')
  .option('-c, --concurrency <n>', 'Concurrent browser contexts', '1')
  .option('--full-site', 'Clone all discoverable same-origin pages (high page/depth budget)', false)
  .option('--ignore-robots', 'Skip robots.txt check', false)
  .option(
    '--page <url>',
    'Clone exactly this page (repeatable): no link following or sitemap seeding',
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .option('-v, --verbose', 'Print DEBUG lines to console (all detail goes to log file regardless)', false)
  .action(async (url: string, options: {
    out: string;
    maxPages: string;
    depth: string;
    concurrency: string;
    fullSite: boolean;
    ignoreRobots: boolean;
    verbose: boolean;
    page?: string[];
  }) => {
    const pages = options.page?.length ? options.page : undefined;
    const fullSite = !pages && !!options.fullSite;
    const maxPages = pages
      ? new Set([url, ...pages]).size
      : fullSite
      ? Math.max(parseInt(options.maxPages, 10) || 50, parseInt(process.env.CLONYFY_FULL_SITE_MAX_PAGES || '10000', 10) || 10000)
      : parseInt(options.maxPages, 10);
    const depth = fullSite
      ? Math.max(parseInt(options.depth, 10) || 3, parseInt(process.env.CLONYFY_FULL_SITE_DEPTH || '256', 10) || 256)
      : parseInt(options.depth, 10);
    await runClone({
      url,
      out: resolve(options.out),
      maxPages,
      depth,
      concurrency: parseInt(options.concurrency, 10),
      ignoreRobots: options.ignoreRobots,
      verbose: options.verbose,
      fullSite,
      ...(pages ? { pages } : {}),
    });
    // The clone is written. A request the site never answers (a huge sitemap, a stalled
    // salvage fetch) must not keep this process alive — the server would see a "stalled"
    // clone for minutes after it finished. (Short wait: cloner.log finishes flushing.)
    await new Promise((r) => setTimeout(r, 500));
    process.exit(0);
  });

program
  .command('serve')
  .description('Start the web UI for cloning and editing sites')
  .option('-p, --port <n>', 'Port to listen on', '3333')
  .option('-o, --out <dir>', 'Base output directory for cloned sites', './output')
  .action(async (options: { port: string; out: string }) => {
    const port = parseInt(options.port, 10);
    const outDir = resolve(options.out);
    await startServer(outDir, port);
  });

program.parseAsync(process.argv).catch((err) => {
  logger.error('Fatal error', err);
  logger.close();
  process.exit(1);
});
