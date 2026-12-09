import { z } from 'zod';

export const TOOL_NAMES = [
  'tabs_context',
  'tabs_create',
  'tabs_close',
  'tabs_adopt',
  'navigate',
  'screenshot',
  'click',
  'hover',
  'drag',
  'type',
  'key',
  'scroll',
  'read_page',
  'find',
  'get_page_text',
  'form_input',
  'eval_js',
  'console',
  'network',
  'wait_for',
  'file_upload',
  'upload_image',
  'resize_window',
  'gif_record',
  'batch',
  'list_browsers',
  'select_browser',
  'dialog',
  'fetch_handle',
] as const;

export type ToolName = (typeof TOOL_NAMES)[number];

export type BatchableToolName = Exclude<ToolName, 'batch'>;

function asZodEnum<T extends string>(values: readonly T[]): [T, ...T[]] {
  const first = values[0];
  if (first === undefined) {
    throw new Error('zod enum requires at least one value');
  }
  return [first, ...values.slice(1)];
}

export const ToolNameSchema = z.enum(asZodEnum(TOOL_NAMES));

const BATCHABLE_TOOL_NAMES = TOOL_NAMES.filter(
  (name): name is BatchableToolName => name !== 'batch',
);

export const BatchableToolNameSchema = z.enum(asZodEnum(BATCHABLE_TOOL_NAMES));

/** `ref_1`, `ref_2`, … minted by the content script for one tab. */
export const RefSchema = z.string().regex(/^ref_[1-9]\d*$/, 'expected a ref id like ref_1');

/**
 * A user-facing browser alias. Aliases are trimmed, 1–64 characters, start
 * with an ASCII letter or digit, and otherwise contain only letters, digits,
 * hyphens and underscores. Matching is case-insensitive, but the spelling the
 * extension reports is preserved for display.
 */
export const BrowserAliasSchema = z
  .string()
  .trim()
  .min(1, 'browser alias must be 1–64 characters')
  .max(64, 'browser alias must be 1–64 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9_-]*$/,
    'browser alias must start with a letter or digit and use only letters, digits, hyphens or underscores',
  );

export type BrowserAlias = z.infer<typeof BrowserAliasSchema>;

const tabIdField = {
  tabId: z.number().int().nonnegative().optional(),
};

const PointSchema = z.object({
  x: z.number(),
  y: z.number(),
});

function requireRefOrPoint(
  value: { ref?: string; x?: number; y?: number },
  ctx: z.RefinementCtx,
  label: string,
): void {
  const hasRef = value.ref !== undefined;
  const hasX = value.x !== undefined;
  const hasY = value.y !== undefined;
  if (!hasRef && !(hasX && hasY)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `${label} requires ref or both x and y`,
    });
  }
  if (!hasRef && hasX !== hasY) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'x and y must be provided together',
    });
  }
}

export const TabsContextInputSchema = z.object({}).strict();
export const TabsContextOutputSchema = z.object({
  tabs: z.array(
    z.object({
      tabId: z.number().int().nonnegative(),
      url: z.string(),
      title: z.string(),
      active: z.boolean(),
      groupId: z.number().int().optional(),
    }),
  ),
});

export const TabsCreateInputSchema = z.object({
  url: z.string().optional(),
});
export const TabsCreateOutputSchema = z.object({
  tabId: z.number().int().nonnegative(),
  url: z.string(),
  title: z.string(),
});

export const TabsCloseInputSchema = z.object({
  tabId: z.number().int().nonnegative(),
});
export const TabsCloseOutputSchema = z.object({
  closed: z.literal(true),
});

export const TabsAdoptInputSchema = z.object({
  tabId: z.number().int().nonnegative(),
});
export const TabsAdoptOutputSchema = TabsCreateOutputSchema;

export const NavigateInputSchema = z.object({
  ...tabIdField,
  url: z.string().optional(),
  direction: z.enum(['back', 'forward', 'reload']).optional(),
  wait: z.enum(['load', 'networkidle']).optional(),
  timeoutMs: z.number().int().positive().optional(),
});
export const NavigateOutputSchema = TabsCreateOutputSchema;

const ScreenshotRegionSchema = z.union([
  z.object({
    x: z.number(),
    y: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
  }),
  z.object({
    ref: RefSchema,
  }),
]);

export const ScreenshotInputSchema = z.object({
  ...tabIdField,
  region: ScreenshotRegionSchema.optional(),
});
export const ScreenshotOutputSchema = z.object({
  handle: z.string(),
  mimeType: z.literal('image/jpeg'),
  width: z.number().positive(),
  height: z.number().positive(),
  scale: z.number().positive(),
  byteLength: z.number().int().nonnegative(),
});

export const ClickInputSchema = z
  .object({
    ...tabIdField,
    ref: RefSchema.optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    button: z.enum(['left', 'right', 'middle']).optional(),
    clickCount: z.number().int().positive().optional(),
  })
  .superRefine((value, ctx) => {
    requireRefOrPoint(value, ctx, 'click');
  });
export const ClickOutputSchema = z.object({ clicked: z.literal(true) });

export const HoverInputSchema = z
  .object({
    ...tabIdField,
    ref: RefSchema.optional(),
    x: z.number().optional(),
    y: z.number().optional(),
  })
  .superRefine((value, ctx) => {
    requireRefOrPoint(value, ctx, 'hover');
  });
export const HoverOutputSchema = z.object({ hovered: z.literal(true) });

export const DragInputSchema = z
  .object({
    ...tabIdField,
    fromRef: RefSchema.optional(),
    toRef: RefSchema.optional(),
    from: PointSchema.optional(),
    to: PointSchema.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.fromRef === undefined && value.from === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'drag requires fromRef or from',
      });
    }
    if (value.toRef === undefined && value.to === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'drag requires toRef or to',
      });
    }
  });
export const DragOutputSchema = z.object({ dragged: z.literal(true) });

export const TypeInputSchema = z.object({
  ...tabIdField,
  text: z.string(),
  ref: RefSchema.optional(),
  submit: z.boolean().optional(),
});
export const TypeOutputSchema = z.object({ typed: z.literal(true) });

export const KeyInputSchema = z.object({
  ...tabIdField,
  key: z.string().min(1),
});
export const KeyOutputSchema = z.object({ pressed: z.literal(true) });

export const ScrollInputSchema = z.object({
  ...tabIdField,
  direction: z.enum(['up', 'down', 'left', 'right']),
  amount: z.number().positive().optional(),
  ref: RefSchema.optional(),
  x: z.number().optional(),
  y: z.number().optional(),
});
export const ScrollOutputSchema = z.object({ scrolled: z.literal(true) });

export const ReadPageInputSchema = z.object({
  ...tabIdField,
  ref: RefSchema.optional(),
  interactiveOnly: z.boolean().optional(),
  depth: z.number().int().nonnegative().optional(),
  maxChars: z.number().int().positive().optional(),
});
export const ReadPageOutputSchema = z.object({
  tree: z.string(),
  truncated: z.boolean(),
  handle: z.string().optional(),
});

export const FindInputSchema = z.object({
  ...tabIdField,
  query: z.string().min(1),
  limit: z.number().int().positive().optional(),
});
export const FindOutputSchema = z.object({
  matches: z.array(
    z.object({
      ref: RefSchema,
      role: z.string(),
      name: z.string(),
      score: z.number(),
    }),
  ),
});

export const GetPageTextInputSchema = z.object({
  ...tabIdField,
  cursor: z.string().optional(),
  maxChars: z.number().int().positive().optional(),
});
export const GetPageTextOutputSchema = z.object({
  text: z.string(),
  next: z.string().optional(),
});

export const FormInputInputSchema = z.object({
  ...tabIdField,
  ref: RefSchema,
  value: z.union([z.string(), z.number(), z.boolean()]).optional(),
  checked: z.boolean().optional(),
  selected: z.union([z.string(), z.array(z.string())]).optional(),
});
export const FormInputOutputSchema = z.object({ set: z.literal(true) });

export const EvalJsInputSchema = z.object({
  ...tabIdField,
  expression: z.string().min(1),
});
export const EvalJsOutputSchema = z.object({
  value: z.unknown(),
});

export const ConsoleInputSchema = z.object({
  ...tabIdField,
  pattern: z.string().optional(),
  limit: z.number().int().positive().optional(),
});
export const ConsoleOutputSchema = z.object({
  messages: z.array(
    z.object({
      level: z.string(),
      text: z.string(),
      ts: z.number(),
      url: z.string().optional(),
    }),
  ),
});

export const NetworkInputSchema = z.object({
  ...tabIdField,
  pattern: z.string().optional(),
  includeBody: z.boolean().optional(),
  limit: z.number().int().positive().optional(),
});
export const NetworkOutputSchema = z.object({
  requests: z.array(
    z.object({
      url: z.string(),
      method: z.string(),
      status: z.number().int(),
      type: z.string(),
      timingMs: z.number(),
    }),
  ),
  handle: z.string().optional(),
});

export const WaitForInputSchema = z
  .object({
    ...tabIdField,
    text: z.string().min(1).optional(),
    selector: z.string().min(1).optional(),
    ref: RefSchema.optional(),
    url: z.string().min(1).optional(),
    networkIdle: z.boolean().optional(),
    timeoutMs: z.number().int().positive().optional(),
  })
  .superRefine((value, ctx) => {
    const hasCondition =
      value.text !== undefined ||
      value.selector !== undefined ||
      value.ref !== undefined ||
      value.url !== undefined ||
      value.networkIdle !== undefined;
    if (!hasCondition) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'wait_for requires text, selector, ref, url, or networkIdle',
      });
    }
  });
export const WaitForOutputSchema = z.object({
  matched: z.literal(true),
  url: z.string(),
});

export const FileUploadInputSchema = z.object({
  ...tabIdField,
  ref: RefSchema,
  paths: z.array(z.string().min(1)).min(1),
});
export const FileUploadOutputSchema = z.object({ uploaded: z.literal(true) });

export const UploadImageInputSchema = z
  .object({
    ...tabIdField,
    ref: RefSchema.optional(),
    path: z.string().min(1).optional(),
    handle: z.string().min(1).optional(),
    mimeType: z.string().min(1).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.path === undefined && value.handle === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'upload_image requires path or handle',
      });
    }
  });
export const UploadImageOutputSchema = z.object({ uploaded: z.literal(true) });

export const ResizeWindowInputSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
  windowId: z.number().int().nonnegative().optional(),
});
export const ResizeWindowOutputSchema = z.object({
  width: z.number().positive(),
  height: z.number().positive(),
});

export const GifRecordInputSchema = z.object({
  ...tabIdField,
  action: z.enum(['start', 'stop', 'export']),
});
export const GifRecordOutputSchema = z.object({
  recording: z.boolean(),
  path: z.string().optional(),
  handle: z.string().optional(),
});

export const BatchStepSchema = z.object({
  tool: BatchableToolNameSchema,
  args: z.record(z.string(), z.unknown()),
});

export const BatchInputSchema = z.object({
  steps: z.array(BatchStepSchema),
  stopOnError: z.boolean().optional(),
});
export const BatchOutputSchema = z.object({
  results: z.array(z.unknown()),
  stoppedAt: z.number().int().nonnegative().optional(),
});

export const ListBrowsersInputSchema = z.object({}).strict();
export const ListBrowsersOutputSchema = z.object({
  browsers: z.array(
    z.object({
      browserId: z.string(),
      browserAlias: BrowserAliasSchema.optional(),
      browser: z.string(),
      profile: z.string(),
      focused: z.boolean(),
      extVersion: z.string(),
    }),
  ),
});

export const SelectBrowserInputSchema = z
  .object({
    /** Exact stable id, or (for convenience) an alias selector. */
    browserId: z.string().min(1).optional(),
    /** Alias selector; exact ids are still preferred when both forms are supplied. */
    browserAlias: BrowserAliasSchema.optional(),
  })
  .refine(
    (value) => value.browserId !== undefined || value.browserAlias !== undefined,
    'select_browser needs browserId or browserAlias',
  );
export const SelectBrowserOutputSchema = z.object({
  browserId: z.string().min(1),
  browserAlias: BrowserAliasSchema.optional(),
});

export const DialogInputSchema = z.object({
  ...tabIdField,
  action: z.enum(['read', 'accept', 'dismiss']),
  promptText: z.string().optional(),
});
export const DialogOutputSchema = z.object({
  open: z.boolean(),
  type: z.string().optional(),
  message: z.string().optional(),
});

export const FetchHandleInputSchema = z.object({
  handle: z.string().min(1),
});
export const FetchHandleOutputSchema = z.record(z.string(), z.unknown());

export const TOOL_INPUT_SCHEMAS: Record<ToolName, z.ZodTypeAny> = {
  tabs_context: TabsContextInputSchema,
  tabs_create: TabsCreateInputSchema,
  tabs_close: TabsCloseInputSchema,
  tabs_adopt: TabsAdoptInputSchema,
  navigate: NavigateInputSchema,
  screenshot: ScreenshotInputSchema,
  click: ClickInputSchema,
  hover: HoverInputSchema,
  drag: DragInputSchema,
  type: TypeInputSchema,
  key: KeyInputSchema,
  scroll: ScrollInputSchema,
  read_page: ReadPageInputSchema,
  find: FindInputSchema,
  get_page_text: GetPageTextInputSchema,
  form_input: FormInputInputSchema,
  eval_js: EvalJsInputSchema,
  console: ConsoleInputSchema,
  network: NetworkInputSchema,
  wait_for: WaitForInputSchema,
  file_upload: FileUploadInputSchema,
  upload_image: UploadImageInputSchema,
  resize_window: ResizeWindowInputSchema,
  gif_record: GifRecordInputSchema,
  batch: BatchInputSchema,
  list_browsers: ListBrowsersInputSchema,
  select_browser: SelectBrowserInputSchema,
  dialog: DialogInputSchema,
  fetch_handle: FetchHandleInputSchema,
};

export const TOOL_OUTPUT_SCHEMAS: Record<ToolName, z.ZodTypeAny> = {
  tabs_context: TabsContextOutputSchema,
  tabs_create: TabsCreateOutputSchema,
  tabs_close: TabsCloseOutputSchema,
  tabs_adopt: TabsAdoptOutputSchema,
  navigate: NavigateOutputSchema,
  screenshot: ScreenshotOutputSchema,
  click: ClickOutputSchema,
  hover: HoverOutputSchema,
  drag: DragOutputSchema,
  type: TypeOutputSchema,
  key: KeyOutputSchema,
  scroll: ScrollOutputSchema,
  read_page: ReadPageOutputSchema,
  find: FindOutputSchema,
  get_page_text: GetPageTextOutputSchema,
  form_input: FormInputOutputSchema,
  eval_js: EvalJsOutputSchema,
  console: ConsoleOutputSchema,
  network: NetworkOutputSchema,
  wait_for: WaitForOutputSchema,
  file_upload: FileUploadOutputSchema,
  upload_image: UploadImageOutputSchema,
  resize_window: ResizeWindowOutputSchema,
  gif_record: GifRecordOutputSchema,
  batch: BatchOutputSchema,
  list_browsers: ListBrowsersOutputSchema,
  select_browser: SelectBrowserOutputSchema,
  dialog: DialogOutputSchema,
  fetch_handle: FetchHandleOutputSchema,
};

export const TOOL_DESCRIPTIONS: Record<ToolName, string> = {
  tabs_context: 'List the tabs in the current session (id, url, title, active).',
  tabs_create: 'Open a tab inside the session tab group.',
  tabs_close: 'Close a tab that belongs to the session.',
  tabs_adopt: 'Move an existing tab into the session group after adopt approval.',
  navigate: 'Go to a URL, or go back, forward, or reload, then wait for load or network idle.',
  screenshot: 'Capture a JPEG of the page or a region, with a scale factor for CSS pixels.',
  click: 'Click an element by ref or CSS coordinates.',
  hover: 'Move the pointer over an element by ref or CSS coordinates.',
  drag: 'Drag from one ref or point to another.',
  type: 'Insert text into the focused element or a ref, optionally submitting.',
  key: 'Press a key chord such as cmd+a.',
  scroll: 'Scroll the page or an element by direction and amount.',
  read_page: 'Read a compact accessibility tree with ref ids.',
  find: 'Fuzzy-match role, name, text, placeholder, or label and return refs.',
  get_page_text: 'Read the main page text, truncated, with a cursor for the next page.',
  form_input: 'Set a form control by ref and fire input and change events.',
  eval_js: 'Evaluate a JavaScript expression in the page.',
  console: 'Read the per-tab console ring buffer, optionally filtered by a regex.',
  network: 'Read recent network requests, with bodies only when asked.',
  wait_for: 'Wait until text, a selector, a ref, a URL, or network idle matches.',
  file_upload: 'Set local file paths on a file input. Paths must stay inside allowed directories.',
  upload_image: 'Paste or drop an image from a local path or a stored handle.',
  resize_window: 'Resize the browser window.',
  gif_record: 'Start, stop, or export a GIF of the tab.',
  batch: 'Run several tool calls in one round-trip.',
  list_browsers: 'List connected browser profiles with their stable id and optional alias.',
  select_browser:
    'Pin the session to a connected browser profile by exact browserId or case-insensitive alias.',
  dialog: 'Read, accept, or dismiss a JavaScript dialog.',
  fetch_handle: 'Fetch a large result previously stored by the daemon.',
};

/**
 * Tools whose successful results can contain page-authored content (or a binary of the page).
 * `fetch_handle` preserves the stored result's flag rather than always being untrusted.
 */
export const UNTRUSTED_CONTENT_TOOLS: ReadonlySet<ToolName> = new Set<ToolName>([
  'read_page',
  'find',
  'get_page_text',
  'eval_js',
  'console',
  'network',
  'dialog',
  'screenshot',
  'gif_record',
]);
