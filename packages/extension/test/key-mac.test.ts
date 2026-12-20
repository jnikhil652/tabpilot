import { describe, expect, it } from 'vitest';

import { ApprovalManager } from '../src/background/approvals';
import { CdpManager } from '../src/background/cdp';
import { TabGroupManager } from '../src/background/tab-groups';
import { macEditingCommand, parseKeyChord, ToolDispatcher } from '../src/background/tools';

interface DebugCommand {
  method: string;
  params?: Record<string, unknown>;
}

async function setup(isMac: boolean) {
  const commands: DebugCommand[] = [];
  const tab = { id: 1, url: 'https://example.com/compose', title: 'Compose', groupId: -1, active: true };
  const chromeApi = {
    tabs: {
      create: async () => ({ ...tab }),
      get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      group: async () => (tab.groupId = 10),
      sendMessage: async () => ({ ok: true }),
    },
    tabGroups: { update: async () => undefined },
    storage: { local: { get: async () => ({}), set: async () => undefined } },
    debugger: {
      attach: async () => undefined,
      detach: async () => undefined,
      onEvent: { addListener: () => undefined },
      async sendCommand(_target: unknown, method: string, params?: Record<string, unknown>) {
        commands.push({ method, ...(params === undefined ? {} : { params }) });
        return {};
      },
    },
  };
  const cdp = new CdpManager({ chromeApi, idleTimeoutMs: 0 });
  const tabGroups = new TabGroupManager({ chromeApi });
  const approvals = new ApprovalManager({ chromeApi, timeoutMs: 30 });
  const dispatcher = new ToolDispatcher({ cdp, tabGroups, approvals, chromeApi, now: () => 100, isMac });
  await approvals.setYoloMode(true);
  await tabGroups.tabsCreate('s', tab.url, true, { agentName: 'codex' });

  const press = async (key: string) => {
    commands.length = 0;
    const result = await dispatcher.dispatch({
      type: 'tool_call',
      id: `key-${key}`,
      sessionId: 's',
      agentName: 'codex',
      tool: 'key',
      args: { tabId: 1, key },
    });
    expect(result.ok).toBe(true);
    return commands.filter((command) => command.method === 'Input.dispatchKeyEvent');
  };
  const dispose = () => {
    cdp.dispose();
    tabGroups.dispose();
    approvals.dispose();
  };
  return { press, dispose };
}

describe('macOS editing shortcuts', () => {
  it('maps editing chords to their commands', () => {
    const command = (chord: string) => macEditingCommand(parseKeyChord(chord));
    expect(command('Meta+a')).toBe('selectAll');
    expect(command('Cmd+A')).toBe('selectAll');
    expect(command('Meta+Shift+z')).toBe('redo');
    expect(command('Meta+Backspace')).toBe('deleteToBeginningOfLine');
    expect(command('Alt+Backspace')).toBe('deleteWordBackward');
    expect(command('Meta+Shift+ArrowLeft')).toBe('moveToBeginningOfLineAndModifySelection');
    expect(command('a')).toBeUndefined();
    expect(command('Shift+a')).toBeUndefined();
    expect(command('Ctrl+a')).toBeUndefined();
    expect(command('Meta+Ctrl+a')).toBeUndefined();
    expect(command('Meta+k')).toBeUndefined();
  });

  it('sends selectAll with Meta+a on macOS', async () => {
    const { press, dispose } = await setup(true);
    const [down, up] = await press('Meta+a');
    expect(down?.params).toMatchObject({ type: 'keyDown', key: 'a', modifiers: 4, commands: ['selectAll'] });
    expect(up?.params).not.toHaveProperty('commands');
    dispose();
  });

  it('sends no command for plain keys or on other platforms', async () => {
    const mac = await setup(true);
    const [enter] = await mac.press('Enter');
    expect(enter?.params).not.toHaveProperty('commands');
    mac.dispose();

    const linux = await setup(false);
    const [down] = await linux.press('Meta+a');
    expect(down?.params).not.toHaveProperty('commands');
    linux.dispose();
  });
});
