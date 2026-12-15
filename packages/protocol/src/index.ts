/**
 * `@tabpilot/protocol` — the single source of truth for every message that
 * crosses a process boundary (extension ⇄ host ⇄ daemon ⇄ mcp/cli), every
 * tool's input/output, the framing helpers, and the shared safety rules.
 *
 * See `docs/PROTOCOL.md` for the human-readable specification of protocol v1.
 */

export * from './errors.js';
export * from './tools.js';
export * from './messages.js';
export * from './safety.js';
export * from './framing.js';
export * from './version.js';
export * from './policy.js';
