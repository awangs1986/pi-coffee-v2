import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../", import.meta.url));

function markdownFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name.startsWith(".") || ["node_modules", "dist"].includes(entry.name)) return [];
    const path = join(directory, entry.name);
    // The imported Computer Use source owns its release profile names.
    if (path === join(root, "pi-coffee-computer-use")) return [];
    return entry.isDirectory() ? markdownFiles(path) : entry.name.endsWith(".md") ? [path] : [];
  });
}

function retiredModeNames(text: string, extensionDoc = false): string[] {
  // Historical filenames/URLs remain valid citations, not selectable modes.
  const prose = text.replace(/`(?:N|\d+(?:\.\d+)?)% Full`/g, "")
    .replace(/danger-full-access/g, "")
    .replace(/https?:\/\/[^\s)<>]+/g, "")
    .replace(/[\w./-]+\.(?:md|ts|js|json)\b/g, "");
  // Imported extension research also discusses full histories and simple oracles.
  // Keep checking commands, mode labels, lists and table cells in those documents.
  if (extensionDoc && !/(?:\/harness\b|\bharness\s+(?:simple|lean|full)\b|\b(?:modes?|select|choose|switch to)\b|模式|\|\s*[`*_]*(?:simple|lean|full)\b[\s`*_]*\||\b(?:simple|lean|full)\b[\s,`*/|]+(?:simple|lean|full)\b)/i.test(prose)) return [];
  return prose.match(/\b(?:simple|lean|full)\b/gi) ?? [];
}

describe("Chat/Work documentation contract", () => {
  it("detects retired commands, tables and prose while allowing source citations", () => {
    expect(retiredModeNames("/harness simple | Lean | Full")).toHaveLength(3);
    expect(retiredModeNames("Chat / Work [audit](docs/gitea-full-audit.md)")).toEqual([]);
    expect(retiredModeNames("Codex sandbox: danger-full-access")).toEqual([]);
    expect(retiredModeNames("Context Usage: `N% Full` or `46% Full`")).toEqual([]);
  });

  it("distinguishes ordinary extension prose from retired user-facing modes", () => {
    expect(retiredModeNames("Read the full history using a simple oracle.", true)).toEqual([]);
    for (const example of ["/harness simple", "Lean mode", "| Full |", "Simple / Lean / Full", "选择 Full 模式"]) {
      expect(retiredModeNames(example, true)).not.toEqual([]);
    }
  });

  it("keeps retired mode vocabulary out of every maintained Markdown document", () => {
    const extensions = join(root, "plugin", "agents", "pi", "extensions") + sep;
    const hits = markdownFiles(root).flatMap((path) => {
      const extensionDoc = path.startsWith(extensions);
      return readFileSync(path, "utf8").split("\n").flatMap((line, index) =>
        retiredModeNames(line, extensionDoc).length ? [`${relative(root, path)}:${index + 1}`] : []);
    });
    expect(hits, "Retire obsolete design text; do not rename old behavior to Chat/Work").toEqual([]);
  });
});
