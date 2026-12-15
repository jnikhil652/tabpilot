import { z } from 'zod';

/**
 * Tool-level error codes. `PROTOCOL_MISMATCH` is a transport failure, not a tool error,
 * and is intentionally absent.
 */
export enum TabPilotErrorCode {
  SITE_NOT_APPROVED = 'SITE_NOT_APPROVED',
  BLOCKED_URL = 'BLOCKED_URL',
  KILL_SWITCH_ACTIVE = 'KILL_SWITCH_ACTIVE',
  TAB_NOT_IN_SESSION = 'TAB_NOT_IN_SESSION',
  APPROVAL_TIMEOUT = 'APPROVAL_TIMEOUT',
  HIGH_RISK_DENIED = 'HIGH_RISK_DENIED',
  NO_BROWSER_CONNECTED = 'NO_BROWSER_CONNECTED',
  DIALOG_OPEN = 'DIALOG_OPEN',
  CDP_ERROR = 'CDP_ERROR',
  /** Read-only mode, a site rule or an account check refused the action. */
  POLICY_DENIED = 'POLICY_DENIED',
  /** The user is working in this tab; see the `handoff` tool. */
  HANDOFF_ACTIVE = 'HANDOFF_ACTIVE',
  INVALID_ARGS = 'INVALID_ARGS',
  NOT_FOUND = 'NOT_FOUND',
  /** Nothing is accepting connections on the daemon socket, or the connect failed. */
  DAEMON_UNREACHABLE = 'DAEMON_UNREACHABLE',
  /** The process was denied connect on the daemon socket (EACCES / EPERM). */
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  INTERNAL_ERROR = 'INTERNAL_ERROR',
}

export const TabPilotErrorCodeSchema = z.nativeEnum(TabPilotErrorCode);

export const TabPilotErrorSchema = z.object({
  code: TabPilotErrorCodeSchema,
  message: z.string(),
  nextStep: z.string().optional(),
  details: z.unknown().optional(),
});

export type TabPilotError = z.infer<typeof TabPilotErrorSchema>;

export function createToolError(
  code: TabPilotErrorCode,
  message: string,
  nextStep?: string,
  details?: unknown,
): TabPilotError {
  const error: TabPilotError = { code, message };
  if (nextStep !== undefined) {
    error.nextStep = nextStep;
  }
  if (details !== undefined) {
    error.details = details;
  }
  return error;
}
