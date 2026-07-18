/**
 * The four token-type series used by every composition view. Fixed order =
 * fixed categorical slots 1-4 (the validated adjacent + all-pairs subset of
 * the reference palette); never cycled or reordered.
 */
export interface TokenSeriesDef {
  key: "promptTokens" | "completionTokens" | "cacheReadTokens" | "cacheWriteTokens";
  label: string;
  cssVar: string;
}

export const TOKEN_SERIES: TokenSeriesDef[] = [
  { key: "promptTokens", label: "Prompt", cssVar: "var(--series-1)" },
  { key: "completionTokens", label: "Completion", cssVar: "var(--series-2)" },
  { key: "cacheReadTokens", label: "Cache read", cssVar: "var(--series-3)" },
  { key: "cacheWriteTokens", label: "Cache write", cssVar: "var(--series-4)" },
];
