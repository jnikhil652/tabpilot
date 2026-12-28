/** `tabpilot flow export <name> --playwright`: a saved flow as a Playwright test. */

import { callerInput, resolveFlowCalls, type FlowTarget, type SavedFlow } from './flows.js';

const lit = (value: string): string =>
  `'${value.replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '\\r')}'`;

const envName = (input: string): string =>
  `FLOW_${input.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase()}`;

/** Same rule as TabPilot: a regular expression, or plain text if it is not one. */
function urlPattern(value: string): string {
  let source = value;
  try {
    new RegExp(value);
  } catch {
    source = value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }
  return `new RegExp(${lit(source)}, 'i')`;
}

/** A value that may hold input references, as an expression. */
function expr(value: string, names: Record<string, string>, encode: boolean): string {
  const parts = value.split(/\{\{inputs\.(\w+)\}\}/);
  if (parts.length === 1) return lit(value);
  return parts
    .flatMap((part, i) => {
      if (i % 2 === 0) return part === '' ? [] : [lit(part)];
      const input = `inputs.${names[part]!}`;
      return [encode ? `encodeURIComponent(${input})` : input];
    })
    .join(' + ');
}

type Condition = SavedFlow['postcondition'];
const expectation = ({ kind, value }: Condition, timeout: number): string =>
  kind === 'url'
    ? `expect(page).toHaveURL(${urlPattern(value)}, { timeout: ${timeout} })`
    : `expect(page.locator('body')).toContainText(${lit(value)}, { timeout: ${timeout} })`;

export function exportPlaywright(
  flow: SavedFlow,
  flows: ReadonlyMap<string, SavedFlow> = resolveFlowCalls(flow),
): string {
  const used = new Set<'field' | 'table' | 'outputs'>();
  const inputs = Object.keys(flow.inputs);
  const body: string[] = [];
  const write = (depth: number, line: string): void => void body.push(`${'  '.repeat(depth)}${line}`);

  const locator = (target: FlowTarget, names: Record<string, string>): string => {
    const { role, nth, row } = target;
    if (nth !== undefined || row !== undefined || role === 'generic') {
      if (target.name === '') throw new Error(`a ${role} without a name cannot be exported`);
      const label = expr(target.name, names, false);
      const scope =
        row === undefined
          ? 'page'
          : `page.getByRole('row').filter({ hasText: ${expr(row, names, false)} })`;
      const found =
        role === 'generic'
          ? `${scope}.getByText(${label}, { exact: true })`
          : `${scope}.getByRole(${lit(role)}, { name: ${label}, exact: true })`;
      return nth === undefined ? found : `${found}.nth(${nth - 1})`;
    }
    const name = expr(target.name, names, false);
    if (role === 'textbox') {
      used.add('field');
      return `field(page, ${name})`;
    }
    return `page.getByRole(${lit(role)}, { name: ${name}, exact: true })`;
  };
  /** `names` maps this flow's inputs to the exported flow's inputs. */
  const steps = (current: SavedFlow, names: Record<string, string>, depth: number, prefix: string): void => {
    let inner = depth;
    if (current.skipIf !== undefined) {
      const { condition, timeoutMs = 3000 } = current.skipIf;
      write(depth, `if (!(await holds(${expectation(condition, timeoutMs)}))) {`);
      inner += 1;
    }
    for (const step of current.steps) {
      if (step.action === 'navigate') write(inner, `await page.goto(${expr(step.url, names, true)});`);
      else if (step.action === 'wait')
        write(inner, `await ${expectation(step.condition, step.timeoutMs ?? 15000)};`);
      else if (step.action === 'click') write(inner, `await ${locator(step.target, names)}.click();`);
      else if (step.action === 'fill') {
        const key = /^\{\{inputs\.(\w+)\}\}$/.exec(step.value)![1]!;
        write(inner, `await ${locator(step.target, names)}.fill(inputs.${names[key]!});`);
      } else if (step.action === 'extract') {
        used.add('outputs');
        const name = lit(`${prefix}${step.output}`);
        if (step.pattern !== undefined) {
          write(inner, `outputs[${name}] = new RegExp(${lit(step.pattern)}).exec(await page.locator('body').innerText())?.[1]?.trim();`);
          write(inner, `expect(outputs[${name}], 'text to read was not found').toBeDefined();`);
        } else if (step.as === 'table') {
          used.add('table');
          write(inner, `outputs[${name}] = await table(${locator(step.target!, names)});`);
        } else write(inner, `outputs[${name}] = (await ${locator(step.target!, names)}.innerText()).trim();`);
      } else {
        const child = flows.get(step.flow)!;
        write(inner, `// Flow "${child.name}"`);
        const mapped = Object.fromEntries(
          Object.keys(child.inputs).map((key) => [key, names[callerInput(step, key)]!]),
        );
        const start = expr(child.startUrl, mapped, true);
        write(inner, `if (page.url() !== ${start}) await page.goto(${start});`);
        steps(child, mapped, inner, `${prefix}${child.name}.`);
      }
    }
    if (current.skipIf !== undefined) write(depth, '}');
    write(depth, `await ${expectation(current.postcondition, 15000)};`);
  };
  const own = Object.fromEntries(inputs.map((key) => [key, key]));
  steps(flow, own, 1, '');

  const all = [flow, ...flows.values()];
  const helpers: string[] = [];
  if (inputs.length > 0)
    helpers.push(`function env(name: string): string {
  const value = process.env[name];
  if (value === undefined) throw new Error(\`set \${name} before running this test\`);
  return value;
}`);
  if (used.has('field'))
    helpers.push(`// Password fields have no role, so they are found by label or placeholder.
function field(page: Page, name: string): Locator {
  const password = page.locator('input[type="password"]');
  return page
    .getByRole('textbox', { name, exact: true })
    .or(password.and(page.getByLabel(name, { exact: true })))
    .or(password.and(page.getByPlaceholder(name, { exact: true })));
}`);
  if (used.has('table'))
    helpers.push(`async function table(target: Locator): Promise<string[][]> {
  const rows = await target.getByRole('row').all();
  return Promise.all(rows.map((row) => row.locator('th, td').allInnerTexts()));
}`);
  if (all.some((f) => f.skipIf !== undefined))
    helpers.push(`const holds = (check: Promise<void>): Promise<boolean> =>
  check.then(() => true, () => false);`);

  const types = used.has('field') ? ', type Locator, type Page' : used.has('table') ? ', type Locator' : '';
  return `// Exported from the TabPilot flow "${flow.name}" (revision ${flow.revision}).
// Playwright starts signed out, unlike TabPilot. Add a storageState if the flow needs a login.
import { expect, test${types} } from '@playwright/test';

${helpers.map((h) => `${h}\n\n`).join('')}test(${lit(flow.description)}, async ({ page }) => {
${inputs.length === 0 ? '' : `  const inputs = {\n${inputs.map((key) => `    ${key}: env(${lit(envName(key))}),`).join('\n')}\n  };\n`}${used.has('outputs') ? '  const outputs: Record<string, unknown> = {};\n' : ''}  await page.goto(${expr(flow.startUrl, own, true)});
${body.join('\n')}
${used.has('outputs') ? "  await test.info().attach('outputs', { body: JSON.stringify(outputs, null, 2) });\n" : ''}});
`;
}
