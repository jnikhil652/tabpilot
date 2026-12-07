/**
 * @tabpilot/extension — MV3 extension entry points land here in Phase 0/1:
 *
 *   src/background/   native port, CDP manager, tab-group/session manager, tool handlers
 *   src/content/      a11y tree + refs, overlay/cursor, console hook
 *   src/offscreen/    GIF encoder, image resize
 *   src/sidepanel/    activity feed, approvals, sessions, settings, audit
 */

export const CONTENT_SCRIPT_ENTRY = './content/index.ts';
