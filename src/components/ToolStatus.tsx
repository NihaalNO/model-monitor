import type { Capability } from '../profiling';

const tone = (status: string) => status === 'Supported' ? 'ok' : status === 'Unverified' ? 'unknown' : 'off';

/** Status as text with a shape cue, so it never depends on color alone. */
export function StatusPill({ status }: { status: string }) {
  return <span className={'status-pill ' + tone(status)}><span aria-hidden="true">{status === 'Supported' ? '●' : status === 'Unverified' ? '◐' : '○'}</span>{status}</span>;
}

/** One line describing whether a tool can be used, with its location and version. */
export function ToolStatus({ capability, name }: { capability?: Capability; name: string }) {
  if (!capability) return <p className="tool-status"><StatusPill status="Unverified"/><span>{name}: not checked yet</span></p>;
  return <p className="tool-status"><StatusPill status={capability.status}/><span>{name}{capability.version ? ` · ${capability.version}` : ''}{capability.path ? <> · <code>{capability.path}</code></> : ''}</span></p>;
}

export const usable = (capability?: Capability) => capability?.status === 'Supported';
