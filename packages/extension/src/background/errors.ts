/**
 * Tool-level errors shared by the background modules.
 *
 * The wire shape is `TabPilotError` from `@tabpilot/protocol`; this class adds
 * `throw`-ability so deep helpers can bail out and the dispatcher can turn the
 * result into a failed `tool_result` without losing the protocol code or the
 * "what to do next" hint every message must carry.
 */

import {
  createToolError,
  TabPilotErrorCode,
  type TabPilotError,
} from '@tabpilot/protocol';

export class ToolError extends Error {
  readonly code: TabPilotErrorCode;
  readonly nextStep?: string;
  readonly details?: unknown;

  constructor(
    code: TabPilotErrorCode,
    message: string,
    nextStep?: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'ToolError';
    this.code = code;
    this.nextStep = nextStep;
    this.details = details;
  }

  toPayload(): TabPilotError {
    return createToolError(this.code, this.message, this.nextStep, this.details);
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

/** Coerce any thrown value into a `ToolError` of an appropriate protocol code. */
export function toToolError(cause: unknown): ToolError {
  if (cause instanceof ToolError) {
    return cause;
  }
  return new ToolError(
    TabPilotErrorCode.INTERNAL_ERROR,
    `unexpected failure — ${messageOf(cause)}`,
    'Retry the tool; if it keeps failing, reload the extension',
  );
}

/** Serialise any thrown value as the `payload.error` shape. */
export function toErrorPayload(cause: unknown): TabPilotError {
  return toToolError(cause).toPayload();
}

/** Canonical next steps from `docs/PROTOCOL.md` §8. */
export const NEXT_STEPS = {
  approval: 'Approve the site in the side panel and retry',
  tabsContext: 'Call tabs_context to list tabs in your session',
  differentSite: 'Open a different site',
  resume: 'Resume from the side panel, then retry',
  retryCdp: 'Detach and retry, or reload the tab',
  invalidArgs: 'Check the tool schema and retry',
  dialog: 'Call dialog to accept or dismiss it',
  openChrome: 'Open Chrome with the TabPilot extension',
} as const;
