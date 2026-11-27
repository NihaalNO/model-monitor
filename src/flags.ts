/// <reference types="vite/client" />
// Feature flags managed in Flagsmith and resolved at build time by scripts/fetch-flags.mjs.
// The running app never contacts Flagsmith: values come from src/generated/flags.json when it
// exists, and otherwise every feature keeps its default (enabled).
export const flagDefaults = {
  gpu_monitoring: true,
  advanced_experiments: true,
  llama_bench: true,
  profiler_capture: true,
  profiler_csv_import: true,
  performance_findings: true,
  attention_analysis: true,
  session_compare: true,
  history_export: true,
} as const;
export type FlagName = keyof typeof flagDefaults;
export const flagNames = Object.keys(flagDefaults) as FlagName[];

const generated = import.meta.glob<Record<string, unknown>>('./generated/flags.json', { eager: true, import: 'default' });
const loaded: Record<string, unknown> = Object.values(generated)[0] ?? {};

export function resolveFlags(source: Record<string, unknown>): Record<FlagName, boolean> {
  return Object.fromEntries(flagNames.map(name => [name, typeof source[name] === 'boolean' ? source[name] : flagDefaults[name]])) as Record<FlagName, boolean>;
}
export const flags = resolveFlags(loaded);
export function isEnabled(name: FlagName): boolean { return flags[name]; }
