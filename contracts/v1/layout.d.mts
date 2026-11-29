import catalog from './catalog.json';

export { catalog };
export class ContractViolation extends Error {
  readonly code: string;
  readonly field: string;
}
export function snapshotBytes(
  snapshot: unknown,
  advertised?: Record<string, number>,
  capabilities?: Record<string, unknown>,
): Uint8Array;
