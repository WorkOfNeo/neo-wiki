// d3-force-3d ships no type declarations. We only use a couple of forces and
// drive them through react-force-graph's d3Force() handle, so a light surface
// is enough. Each force is a callable with chainable configurators.
declare module "d3-force-3d" {
  interface Force {
    (alpha: number): void;
    // chainable configurators all return the force; we don't lean on their
    // individual signatures, so accept anything and return Force.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    [method: string]: (...args: any[]) => Force;
    initialize?: (nodes: unknown[]) => void;
  }
  export function forceCollide(radius?: unknown): Force;
  export function forceX(x?: unknown): Force;
  export function forceY(y?: unknown): Force;
  export function forceManyBody(): Force;
  export function forceCenter(x?: number, y?: number): Force;
  export function forceLink(links?: unknown[]): Force;
  export function forceSimulation(nodes?: unknown[]): Force;
}
