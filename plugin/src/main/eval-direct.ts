/**
 * The one place that calls `eval`, alone here because bundlers warn about it. It MUST stay a
 * *direct* eval, never `(0, eval)(source)`: Figma's sandbox wraps plugin code in
 * `with (scopeProxy) { ... }`, and only a direct eval inherits that scope, where `figma` resolves.
 */
export const evalDirect = (source: string): unknown => eval(source);
