import { readFileSync } from "node:fs";
import { proseLines } from "./markdown.mjs";

const file = process.env.file ?? "README.md";
if (!file.endsWith(".md")) throw new Error("Choose a Markdown file.");
const lines = readFileSync(file, "utf8").split(/\r?\n/);
const titles = [];
for (const [index, line] of proseLines(lines)) {
  const match = /^ {0,3}(#{1,6})\s+(.+)$/.exec(line);
  if (match) titles.push({ index, depth: match[1].length, title: match[2].trim() });
}
if (!process.env.heading) {
  for (const { index, title } of titles) console.log(index + 1, title);
} else {
  const matches = titles.filter((t) => t.title === process.env.heading);
  if (matches.length !== 1) throw new Error("Use a unique heading from just docs <file>.");
  const [start] = matches;
  const end = titles.find((t) => t.index > start.index && t.depth <= start.depth);
  console.log(lines.slice(start.index, end?.index).join("\n").trimEnd());
}
