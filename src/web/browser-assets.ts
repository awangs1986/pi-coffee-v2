import {isShellPath} from "./conversation-route.js";
const ASSET_TYPES: Record<string, string> = {
  html: "text/html; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  woff2: "font/woff2",
};

/**
 * The shell is a flat set of files directly under `public/`, plus the generated
 * Diff bundle under `public/vendor/` and the explicitly named sync worker. Only a single safe path
 * segment with a known extension is served, so `..`, deeper paths, and anything
 * else never reach the filesystem.
 */
export function resolveAsset(path: string): { file: string; contentType: string } | undefined {
  if(path === '/plugins/completion-speech/browser.js' || path === '/plugins/completion-speech/presentation.js')return {file:path.slice(1),contentType:ASSET_TYPES.js};
  if(path === "/workers/conversation-sync.js")return {file:"workers/conversation-sync.js",contentType:ASSET_TYPES.js};
  if (isShellPath(path)) return { file: "index.html", contentType: ASSET_TYPES.html };
  const vendor = /^\/vendor\/([A-Za-z0-9_-]+)\.js$/.exec(path);
  if (vendor !== null) return { file: `vendor/${vendor[1]}.js`, contentType: ASSET_TYPES.js };
  const match = /^\/([A-Za-z0-9_-]+)\.([a-z0-9]+)$/.exec(path);
  if (match === null) return undefined;
  const contentType = ASSET_TYPES[match[2]];
  if (typeof contentType !== "string") return undefined;
  return { file: `${match[1]}.${match[2]}`, contentType };
}
