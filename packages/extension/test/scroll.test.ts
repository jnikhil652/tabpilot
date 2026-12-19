import { afterEach, describe, expect, it, vi } from 'vitest';

import { ScrollOutputSchema, TabPilotErrorCode, type ToolName } from '@tabpilot/protocol';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { ToolDispatcher } from '../src/background/tools';

interface DebugCommand {
  method: string;
  params?: Record<string, unknown>;
}

interface HarnessOptions {
  /** When false, the wheel does not move the fake page. Default true. */
  wheelMoves?: boolean;
  /** When true, the wheel command rejects like a detached Chrome build. Default false. */
  wheelRejects?: boolean;
  /** When true, the wheel command never answers. Default false. */
  wheelHangs?: boolean;
  /** When true, position reads fail so the measured position is unknown. Default false. */
  positionReadsFail?: boolean;
  /** When false, the scrollBy fallback does not move it either. Default true. */
  scrollByMoves?: boolean;
  viewportWidth?: number;
  viewportHeight?: number;
  startX?: number;
  startY?: number;
  maxX?: number;
  maxY?: number;
  refPoint?: { x: number; y: number };
}

const clamp = (value: number, max: number): number => Math.min(max, Math.max(0, value));

function createHarness(options: HarnessOptions = {}) {
  const commands: DebugCommand[] = [];
  const wheelMoves = options.wheelMoves !== false;
  const scrollByMoves = options.scrollByMoves !== false;
  const maxX = options.maxX ?? 10_000;
  const maxY = options.maxY ?? 10_000;
  const refPoint = options.refPoint ?? { x: 77, y: 88 };
  const position = { x: options.startX ?? 0, y: options.startY ?? 0 };
  const tab = { id: 1, url: 'https://example.com/feed', title: 'Feed', groupId: -1, active: true };

  const deltaFrom = (expression: string, key: 'left' | 'top'): number => {
    const match = new RegExp(`${key}:\\s*(-?\\d+(?:\\.\\d+)?)`).exec(expression);
    return match === null ? 0 : Number(match[1]);
  };

  const chromeApi = {
    tabs: {
      create: async () => ({ ...tab }),
      get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      group: async () => (tab.groupId = 10),
      async sendMessage(_tabId: number, message: { type?: string }): Promise<unknown> {
        if (message.type === 'resolve_ref') {
          return {
            ok: true,
            x: refPoint.x,
            y: refPoint.y,
            width: 20,
            height: 12,
            isHighRisk: false,
          };
        }
        return { ok: true };
      },
    },
    tabGroups: { update: async () => undefined },
    storage: { local: { get: async () => ({}), set: async () => undefined } },
    debugger: {
      attach: async () => undefined,
      detach: async () => undefined,
      onEvent: { addListener: () => undefined },
      async sendCommand(
        _target: unknown,
        method: string,
        params?: Record<string, unknown>,
      ): Promise<unknown> {
        commands.push({ method, ...(params === undefined ? {} : { params }) });
        if (method === 'Page.getLayoutMetrics') {
          return {
            cssVisualViewport: {
              clientWidth: options.viewportWidth ?? 800,
              clientHeight: options.viewportHeight ?? 600,
              pageX: 0,
              pageY: 0,
            },
            cssContentSize: {
              width: options.viewportWidth ?? 800,
              height: options.viewportHeight ?? 600,
            },
          };
        }
        if (method === 'Input.dispatchMouseEvent' && params?.['type'] === 'mouseWheel') {
          if (options.wheelRejects === true) {
            throw new Error('Detached while handling command.');
          }
          if (options.wheelHangs === true) {
            return new Promise<unknown>(() => undefined);
          }
          if (wheelMoves) {
            position.x = clamp(position.x + Number(params['deltaX'] ?? 0), maxX);
            position.y = clamp(position.y + Number(params['deltaY'] ?? 0), maxY);
          }
          return {};
        }
        if (method === 'Runtime.evaluate') {
          const expression = String(params?.['expression'] ?? '');
          if (options.positionReadsFail === true && expression.includes('elementFromPoint') && !expression.includes('scrollBy')) {
            throw new Error('Detached while handling command.');
          }
          if (expression.includes('scrollBy')) {
            if (scrollByMoves) {
              position.x = clamp(position.x + deltaFrom(expression, 'left'), maxX);
              position.y = clamp(position.y + deltaFrom(expression, 'top'), maxY);
            }
            return { result: { value: true } };
          }
          if (expression.includes('elementFromPoint')) {
            return { result: { value: { x: position.x, y: position.y } } };
          }
          return { result: { value: true } };
        }
        return {};
      },
    },
  };

  const cdp = new CdpManager({ chromeApi, idleTimeoutMs: 0 });
  const tabGroups = new TabGroupManager({ chromeApi });
  const approvals = new ApprovalManager({ chromeApi, timeoutMs: 30 });
  const dispatcher = new ToolDispatcher({ cdp, tabGroups, approvals, chromeApi, now: () => 100 });

  return { commands, position, cdp, tabGroups, approvals, dispatcher };
}

type Harness = ReturnType<typeof createHarness>;

async function setup(options: HarnessOptions = {}): Promise<Harness> {
  const harness = createHarness(options);
  await harness.approvals.setYoloMode(true);
  await harness.tabGroups.tabsCreate('s', 'https://example.com/feed', true, {
    agentName: 'codex',
  });
  return harness;
}

async function callScroll(harness: Harness, args: Record<string, unknown>) {
  return harness.dispatcher.dispatch({
    type: 'tool_call',
    id: 'scroll-1',
    sessionId: 's',
    agentName: 'codex',
    tool: 'scroll' as ToolName,
    args: { tabId: 1, ...args },
  });
}

function wheelCommands(commands: DebugCommand[]): DebugCommand[] {
  return commands.filter(
    (command) =>
      command.method === 'Input.dispatchMouseEvent' && command.params?.['type'] === 'mouseWheel',
  );
}

function scrollByCommands(commands: DebugCommand[]): DebugCommand[] {
  return commands.filter(
    (command) =>
      command.method === 'Runtime.evaluate' &&
      String(command.params?.['expression'] ?? '').includes('scrollBy'),
  );
}

describe('scroll', () => {
  const harnesses: Harness[] = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const harness of harnesses) {
      harness.cdp.dispose();
      harness.tabGroups.dispose();
      harness.approvals.dispose();
    }
    harnesses.length = 0;
  });

  it('defaults the wheel to the centre of the viewport', async () => {
    const harness = await setup({ viewportWidth: 800, viewportHeight: 600 });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down' });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 500 } });
    expect(ScrollOutputSchema.safeParse(result.result).success).toBe(true);
    const wheels = wheelCommands(harness.commands);
    expect(wheels).toHaveLength(1);
    expect(wheels[0]?.params).toMatchObject({ x: 400, y: 300, deltaX: 0, deltaY: 500 });
    expect(
      harness.commands.some((command) => command.method === 'Page.getLayoutMetrics'),
    ).toBe(true);
    expect(scrollByCommands(harness.commands)).toHaveLength(0);
  });

  it('reports the actual pixels moved when the page clamps the scroll', async () => {
    const harness = await setup({ startY: 100, maxY: 250 });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 500 });

    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 150 } });
    expect(scrollByCommands(harness.commands)).toHaveLength(0);
  });

  it('falls back to scrollBy when the wheel does not move the page', async () => {
    const harness = await setup({ wheelMoves: false });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 300 });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 300 } });
    const fallbacks = scrollByCommands(harness.commands);
    expect(fallbacks).toHaveLength(1);
    expect(String(fallbacks[0]?.params?.['expression'] ?? '')).toContain('top: 300');
    expect(String(fallbacks[0]?.params?.['expression'] ?? '')).toContain("'instant'");
  });

  it('reports scrolled:false with a warning when nothing moves', async () => {
    const harness = await setup({ wheelMoves: false, scrollByMoves: false });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 300 });

    expect(result.ok).toBe(true);
    expect(result.result).toMatchObject({
      scrolled: false,
      moved: { x: 0, y: 0 },
      warning: expect.stringContaining('Nothing moved'),
    });
    expect(ScrollOutputSchema.safeParse(result.result).success).toBe(true);
    expect(result._meta?.untrusted).toBe(false);
    expect(scrollByCommands(harness.commands)).toHaveLength(1);
  });

  it('uses explicit x/y for the wheel', async () => {
    const harness = await setup();
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 120, x: 123, y: 456 });

    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 120 } });
    const wheels = wheelCommands(harness.commands);
    expect(wheels).toHaveLength(1);
    expect(wheels[0]?.params).toMatchObject({ x: 123, y: 456, deltaY: 120 });
    expect(
      harness.commands.some((command) => command.method === 'Page.getLayoutMetrics'),
    ).toBe(false);
  });

  it('uses the ref point for the wheel', async () => {
    const harness = await setup({ refPoint: { x: 77, y: 88 } });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 200, ref: 'ref_1' });

    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 200 } });
    const wheels = wheelCommands(harness.commands);
    expect(wheels).toHaveLength(1);
    expect(wheels[0]?.params).toMatchObject({ x: 77, y: 88, deltaY: 200 });
  });

  it('scrolls horizontally and reports x movement', async () => {
    const harness = await setup();
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'right', amount: 200 });

    expect(result.result).toEqual({ scrolled: true, moved: { x: 200, y: 0 } });
    const wheels = wheelCommands(harness.commands);
    expect(wheels[0]?.params).toMatchObject({ deltaX: 200, deltaY: 0 });
  });

  it('falls back to scrollBy when the wheel command rejects', async () => {
    const harness = await setup({ wheelRejects: true });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 300, x: 100, y: 100 });

    expect(result.ok).toBe(true);
    expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 300 } });
    expect(wheelCommands(harness.commands)).toHaveLength(1);
    expect(scrollByCommands(harness.commands)).toHaveLength(1);
  });

  it('falls back to scrollBy when the wheel command never answers', async () => {
    const harness = await setup({ wheelHangs: true });
    harnesses.push(harness);

    vi.useFakeTimers();
    try {
      const pending = callScroll(harness, { direction: 'down', amount: 300, x: 100, y: 100 });
      await vi.advanceTimersByTimeAsync(5_000);
      const result = await pending;

      expect(result.ok).toBe(true);
      expect(result.result).toEqual({ scrolled: true, moved: { x: 0, y: 300 } });
      expect(wheelCommands(harness.commands)).toHaveLength(1);
      expect(scrollByCommands(harness.commands)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('throws the CDP error when the wheel rejects and the position cannot be read', async () => {
    const harness = await setup({ wheelRejects: true, positionReadsFail: true });
    harnesses.push(harness);

    const result = await callScroll(harness, { direction: 'down', amount: 300, x: 100, y: 100 });

    expect(result.ok).toBe(false);
    expect(result.error?.code).toBe(TabPilotErrorCode.CDP_ERROR);
    expect(result.error?.message).toContain('Detached while handling command.');
  });
});
