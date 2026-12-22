/** Ranking for `search_design_system`, over whatever the caller could enumerate. */

export interface SearchCandidate {
  id: string;
  name: string;
  kind: "component" | "componentSet" | "variableCollection";
  /** The published key, which is what `import_library_asset` takes. */
  key?: string;
  /** True when the component comes from a library rather than this file. */
  remote?: boolean;
  libraryName?: string;
}

/** `score` is 0-1; higher is a stronger match. */
export type SearchHit = SearchCandidate & { score: number };

// Whitespace and ASCII punctuation, so a query in any script still has something to match. The
// sandbox is not promised to support Unicode property escapes such as `\p{L}`.
const SEPARATORS = /[\s!-/:-@[-`{-~]+/g;

const normalise = (value: string): string =>
  value.normalize("NFC").toLowerCase().replace(SEPARATORS, "");

const parts = (name: string, separator: string | RegExp): string[] =>
  name.split(separator).map(normalise).filter(Boolean);

/** Whether a name contains a query, ignoring case and separators. */
export const matchesQuery = (query: string, name: string): boolean => {
  const needle = normalise(query);
  return needle !== "" && normalise(name).includes(needle);
};

/** 1 for the whole name or one `/` segment, then a whole word, a prefix, a word's prefix, the rest. */
const scoreName = (needle: string, name: string): number => {
  const whole = normalise(name);
  if (whole === needle || parts(name, "/").includes(needle)) return 1;
  const words = parts(name, SEPARATORS);
  if (words.includes(needle)) return 0.9;
  if (whole.startsWith(needle)) return 0.8;
  return words.some((word) => word.startsWith(needle)) ? 0.7 : 0.5;
};

/** The matching candidates, strongest first. */
export const rankResults = (query: string, candidates: SearchCandidate[]): SearchHit[] =>
  candidates
    .filter(({ name }) => matchesQuery(query, name))
    .map((candidate) => ({ ...candidate, score: scoreName(normalise(query), candidate.name) }))
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
