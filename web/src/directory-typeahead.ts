export type DirectoryMatchSpan = {
  text: string;
  match: boolean;
};

function mergeSpans(spans: DirectoryMatchSpan[]): DirectoryMatchSpan[] {
  const out: DirectoryMatchSpan[] = [];
  for (const span of spans) {
    if (!span.text) continue;
    const prev = out[out.length - 1];
    if (prev && prev.match === span.match) {
      prev.text += span.text;
    } else {
      out.push({ text: span.text, match: span.match });
    }
  }
  return out;
}

function maskToSpans(text: string, matched: Uint8Array): DirectoryMatchSpan[] {
  const spans: DirectoryMatchSpan[] = [];
  let start = 0;
  for (let i = 1; i <= text.length; i++) {
    if (i === text.length || matched[i] !== matched[start]) {
      spans.push({
        text: text.slice(start, i),
        match: matched[start] === 1,
      });
      start = i;
    }
  }
  return mergeSpans(spans);
}

function wordBoundaryIndex(lower: string, needle: string): number {
  for (let i = 1; i < lower.length; i++) {
    const prev = lower[i - 1];
    if (
      (prev === "-" || prev === "_" || prev === "." || prev === " ") &&
      lower.startsWith(needle, i)
    ) {
      return i;
    }
  }
  return -1;
}

/**
 * Split a directory candidate into plain/highlighted text spans for safe DOM rendering.
 */
export function highlightDirectoryMatch(
  candidate: string,
  rawQuery: string,
): DirectoryMatchSpan[] {
  if (!candidate) return [];
  let q = rawQuery.trim();
  while (q.startsWith("./")) q = q.slice(2);
  if (q.length > 1) q = q.replace(/\/+$/, "");
  if (!q || q === "." || q === "/") {
    return [{ text: candidate, match: false }];
  }

  const candLower = candidate.toLowerCase();
  const qLower = q.toLowerCase();

  // For absolute path queries like "/home/me/proj", highlight the leaf query token
  // after the shared directory prefix so the distinguishing part stands out.
  if (q.startsWith("/")) {
    const slash = qLower.lastIndexOf("/");
    const dirPrefix = qLower.slice(0, slash + 1);
    const leaf = qLower.slice(slash + 1);
    if (leaf && candLower.startsWith(dirPrefix)) {
      const rest = candLower.slice(dirPrefix.length);
      const idx = rest.indexOf(leaf);
      if (idx >= 0) {
        const absIdx = dirPrefix.length + idx;
        return mergeSpans([
          { text: candidate.slice(0, absIdx), match: false },
          { text: candidate.slice(absIdx, absIdx + leaf.length), match: true },
          { text: candidate.slice(absIdx + leaf.length), match: false },
        ]);
      }
    }
  }

  if (!qLower.includes("/")) {
    const lastSlash = candLower.lastIndexOf("/");
    const baseOffset = lastSlash + 1;
    const baseLower = candLower.slice(baseOffset);
    let baseIdx = baseLower.startsWith(qLower)
      ? 0
      : wordBoundaryIndex(baseLower, qLower);
    if (baseIdx < 0) baseIdx = baseLower.indexOf(qLower);
    if (baseIdx >= 0) {
      const start = baseOffset + baseIdx;
      return mergeSpans([
        { text: candidate.slice(0, start), match: false },
        { text: candidate.slice(start, start + q.length), match: true },
        { text: candidate.slice(start + q.length), match: false },
      ]);
    }
  }

  const fullIdx = candLower.indexOf(qLower);
  if (fullIdx >= 0) {
    return mergeSpans([
      { text: candidate.slice(0, fullIdx), match: false },
      { text: candidate.slice(fullIdx, fullIdx + q.length), match: true },
      { text: candidate.slice(fullIdx + q.length), match: false },
    ]);
  }

  if (qLower.includes("/")) {
    const qParts = qLower.split("/").filter(Boolean);
    const cParts = candLower.split("/");
    if (qParts.length > 0 && qParts.length <= cParts.length) {
      const mask = new Uint8Array(candidate.length);
      let offset = 0;
      let qi = 0;
      for (let ci = 0; ci < cParts.length && qi < qParts.length; ci++) {
        const seg = cParts[ci]!;
        const needle = qParts[qi]!;
        const matchAt = seg.startsWith(needle)
          ? 0
          : wordBoundaryIndex(seg, needle);
        if (matchAt >= 0) {
          mask.fill(1, offset + matchAt, offset + matchAt + needle.length);
          qi++;
        }
        offset += seg.length + 1;
      }
      if (qi === qParts.length) {
        return maskToSpans(candidate, mask);
      }
    }
  }

  if (qLower.includes(" ")) {
    const tokens = qLower.split(/\s+/).filter(Boolean);
    const mask = new Uint8Array(candidate.length);
    let allMatched = tokens.length > 0;
    for (const tok of tokens) {
      const idx = candLower.indexOf(tok);
      if (idx < 0) {
        allMatched = false;
        break;
      }
      mask.fill(1, idx, idx + tok.length);
    }
    if (allMatched) {
      return maskToSpans(candidate, mask);
    }
  }

  return [{ text: candidate, match: false }];
}

/**
 * Compute the Tab-completed directory input value (ending in "/" for drill-down),
 * or null if the input already matches so Tab can advance focus to dialog buttons.
 */
export function completeDirectoryInput(
  currentValue: string,
  suggestion: string | undefined,
): string | null {
  if (!suggestion || suggestion === ".") return null;
  const trimmed = currentValue.trim();
  const target =
    suggestion === "/" || suggestion.endsWith("/")
      ? suggestion
      : `${suggestion}/`;
  if (trimmed === target) {
    return null;
  }
  return target;
}

/**
 * Resolve which directory path to open when the file-browser dialog is submitted.
 */
export function resolveSubmittedDirectory(
  inputValue: string,
  suggestions: readonly string[],
  selectedIndex: number,
  suggestionsStale: boolean,
  fallbackDir: string,
): string {
  if (
    !suggestionsStale &&
    selectedIndex >= 0 &&
    selectedIndex < suggestions.length
  ) {
    return suggestions[selectedIndex]!;
  }
  return inputValue.trim() || fallbackDir || ".";
}
