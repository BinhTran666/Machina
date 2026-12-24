// Keep original line numbers for section lookup while skipping fenced examples.
export function* proseLines(lines) {
  let fence;
  for (const [index, line] of lines.entries()) {
    if (fence) {
      if (fence.test(line)) fence = undefined;
      continue;
    }
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      fence = new RegExp(`^ {0,3}${marker[0]}{${marker.length},}\\s*$`);
      continue;
    }
    yield [index, line];
  }
}
