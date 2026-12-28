import { z } from 'zod';

import { TabPilotErrorSchema } from './errors.js';
import { PolicySchema } from './policy.js';
import { BrowserAliasSchema, TOOL_INPUT_SCHEMAS, ToolNameSchema } from './tools.js';

export const PROTOCOL_VERSION = 1;

export const HelloMessageSchema = z.object({
  type: z.literal('hello'),
  role: z.enum(['host', 'client']),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  browser: z.string().optional(),
  profile: z.string().optional(),
  extVersion: z.string().optional(),
  browserId: z.string().optional(),
  browserAlias: BrowserAliasSchema.optional(),
  agentName: z.string().optional(),
  sessionName: z.string().optional(),
  /** Refuse changes for the rest of this session. Cannot be undone by a later hello. */
  readOnly: z.boolean().optional(),
  /** Save screenshots of this session for `tabpilot replay`. */
  replay: z.boolean().optional(),
  /** Set when a CLI command reads the results itself, such as `flow login`. */
  via: z.string().max(80).optional(),
  pid: z.number().int().nonnegative().optional(),
});

export const HelloAckMessageSchema = z.object({
  type: z.literal('hello_ack'),
  protocolVersion: z.literal(PROTOCOL_VERSION),
  sessionId: z.string().optional(),
  browserId: z.string().optional(),
  tabGroupLabel: z.string().optional(),
  tabGroupColor: z.string().optional(),
  killSwitchActive: z.boolean().optional(),
  /**
   * Package version of the answering daemon. Optional so a broker from before
   * this field still parses; clients treat a missing value as stale.
   */
  daemonVersion: z.string().min(1).optional(),
  /** Unix ms when that daemon process started. */
  startedAt: z.number().int().nonnegative().optional(),
});

/** Local client → daemon. Asks the broker to exit so a newer build can bind the socket. */
export const ShutdownMessageSchema = z.object({
  type: z.literal('shutdown'),
  id: z.string().min(1).optional(),
});

/** Daemon → client, sent before the process closes the socket and exits. */
export const ShutdownAckMessageSchema = z.object({
  type: z.literal('shutdown_ack'),
  id: z.string().min(1).optional(),
});

/**
 * The envelope without the arg cross-check. `z.discriminatedUnion` only accepts
 * plain object schemas, so the union carries this shape and applies
 * `validateToolCallArgs` through a `superRefine` below.
 */
const ToolCallMessageBaseSchema = z.object({
  type: z.literal('tool_call'),
  id: z.string().min(1),
  sessionId: z.string().min(1),
  agentName: z.string().optional(),
  browserId: z.string().optional(),
  /** The client expects this exact browser; fail instead of silently rerouting. */
  expectedBrowserId: z.string().optional(),
  tool: ToolNameSchema,
  args: z.record(z.string(), z.unknown()),
  timeoutMs: z.number().int().positive().optional(),
  /** Added by the daemon for the extension to enforce. */
  policy: PolicySchema.optional(),
  /** The session asked for replay screenshots. */
  replay: z.boolean().optional(),
});

function validateToolCallArgs(
  message: { tool: z.infer<typeof ToolNameSchema>; args: Record<string, unknown> },
  ctx: z.RefinementCtx,
): void {
  const schema = TOOL_INPUT_SCHEMAS[message.tool];
  const parsed = schema.safeParse(message.args);
  if (!parsed.success) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['args'],
      message: `args do not match the ${message.tool} input schema`,
    });
  }
}

export const ToolCallMessageSchema = ToolCallMessageBaseSchema.superRefine(
  validateToolCallArgs,
);

/** What an action touched, in terms that still mean something later. */
export const JournalTargetSchema = z.object({
  role: z.string(),
  name: z.string(),
  /** True when no other element on the page has this role and name. */
  unique: z.boolean(),
  /** Its place, from 1, among the elements with this role and name. Only when not unique. */
  nth: z.number().int().positive().optional(),
  /** Link address, for links only. */
  href: z.string().optional(),
});
export type JournalTarget = z.infer<typeof JournalTargetSchema>;

/** Sent by the extension, kept by the daemon, never passed on to the agent. */
export const JournalMetaSchema = z.object({
  url: z.string().optional(),
  target: JournalTargetSchema.optional(),
  /** JPEG of the page as base64, only when the user or session asked for it. */
  shot: z.string().optional(),
  /** One entry per step of a batch. */
  steps: z
    .array(
      z.object({
        ok: z.boolean(),
        url: z.string().optional(),
        target: JournalTargetSchema.optional(),
        shot: z.string().optional(),
      }),
    )
    .optional(),
});
export type JournalMeta = z.infer<typeof JournalMetaSchema>;

export const ToolResultMetaSchema = z.object({
  untrusted: z.boolean().optional(),
  handle: z.string().optional(),
  truncated: z.boolean().optional(),
  durationMs: z.number().nonnegative().optional(),
  journal: JournalMetaSchema.optional(),
});

export const ToolResultMessageSchema = z.object({
  type: z.literal('tool_result'),
  id: z.string().min(1),
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: TabPilotErrorSchema.optional(),
  _meta: ToolResultMetaSchema.optional(),
});

export const ApprovalRequestMessageSchema = z.object({
  type: z.literal('approval_request'),
  id: z.string().min(1),
  kind: z.enum(['site', 'adopt', 'high_risk']),
  sessionId: z.string().min(1),
  agentName: z.string().min(1),
  origin: z.string().min(1),
  tabId: z.number().int().nonnegative().optional(),
  description: z.string().min(1),
  actionText: z.string().optional(),
});

export const ApprovalResponseMessageSchema = z.object({
  type: z.literal('approval_response'),
  id: z.string().min(1),
  decision: z.enum(['allow_once', 'allow_agent', 'always', 'block', 'deny']),
});

export const EventMessageSchema = z.object({
  type: z.literal('event'),
  event: z.enum([
    'kill_switch',
    'session_update',
    'audit',
    'browser_list',
    'browser_wait',
    'approval_pending',
    'recorded_action',
  ]),
  payload: z.unknown(),
});

/** One thing the user did by hand while recording. Values are never included. */
export const RecordedActionPayloadSchema = z.object({
  recordingId: z.string().regex(/^rec_\d{8}_\d{6}$/),
  /** `recording_end` carries the page the task ended on. */
  tool: z.enum(['click', 'form_input', 'key', 'navigate', 'recording_end']),
  url: z.string().optional(),
  target: JournalTargetSchema.optional(),
  args: z.object({ url: z.string().optional(), direction: z.literal('back').optional() }).strict(),
});
export type RecordedActionPayload = z.infer<typeof RecordedActionPayloadSchema>;

export const PingMessageSchema = z.object({
  type: z.literal('ping'),
  id: z.string().min(1),
  ts: z.number(),
});

export const PongMessageSchema = z.object({
  type: z.literal('pong'),
  id: z.string().min(1),
  ts: z.number(),
});

export const WireMessageSchema = z
  .discriminatedUnion('type', [
    HelloMessageSchema,
    HelloAckMessageSchema,
    ShutdownMessageSchema,
    ShutdownAckMessageSchema,
    ToolCallMessageBaseSchema,
    ToolResultMessageSchema,
    ApprovalRequestMessageSchema,
    ApprovalResponseMessageSchema,
    EventMessageSchema,
    PingMessageSchema,
    PongMessageSchema,
  ])
  .superRefine((message, ctx) => {
    if (message.type === 'tool_call') {
      validateToolCallArgs(message, ctx);
    }
  });

export type HelloMessage = z.infer<typeof HelloMessageSchema>;
export type HelloAckMessage = z.infer<typeof HelloAckMessageSchema>;
export type ShutdownMessage = z.infer<typeof ShutdownMessageSchema>;
export type ShutdownAckMessage = z.infer<typeof ShutdownAckMessageSchema>;
export type ToolCallMessage = z.infer<typeof ToolCallMessageBaseSchema>;
export type ToolResultMessage = z.infer<typeof ToolResultMessageSchema>;
export type ToolResultMeta = z.infer<typeof ToolResultMetaSchema>;
export type ApprovalRequestMessage = z.infer<typeof ApprovalRequestMessageSchema>;
export type ApprovalResponseMessage = z.infer<typeof ApprovalResponseMessageSchema>;
export type EventMessage = z.infer<typeof EventMessageSchema>;
export type PingMessage = z.infer<typeof PingMessageSchema>;
export type PongMessage = z.infer<typeof PongMessageSchema>;
export type WireMessage = z.infer<typeof WireMessageSchema>;
