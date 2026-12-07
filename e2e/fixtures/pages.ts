/**
 * HTML and JSON bodies for the local TabPilot fixture site.
 * The server in `./server.ts` is the only caller.
 */

export interface FixtureResponse {
  status: number;
  contentType: string;
  body: string;
}

const HTML = 'text/html; charset=utf-8';

function document(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <title>${title}</title>
  <style>
    body { font-family: system-ui, sans-serif; margin: 24px; line-height: 1.4; }
    label { display: block; margin: 12px 0; }
    li.row { min-height: 48px; }
  </style>
</head>
<body>
${body}
</body>
</html>
`;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function indexPage(): string {
  return document(
    'TabPilot fixtures',
    `<h1>TabPilot fixtures</h1>
<nav>
  <ul>
    <li><a href="/form">Form</a></li>
    <li><a href="/shadow">Shadow DOM</a></li>
    <li><a href="/iframe">Iframe</a></li>
    <li><a href="/iframe-child">Iframe child</a></li>
    <li><a href="/dialogs">Dialogs</a></li>
    <li><a href="/upload">Upload</a></li>
    <li><a href="/scroll">Infinite scroll</a></li>
    <li><a href="/console-and-network">Console and network</a></li>
  </ul>
</nav>
<p>Slow JSON lives at <a href="/api/slow?delay=150">/api/slow</a>.</p>`,
  );
}

export function formPage(submitted?: Readonly<Record<string, string>>): string {
  const submittedBlock =
    submitted === undefined
      ? '<section id="submitted"><p>No submission yet.</p></section>'
      : `<section id="submitted">
  <h2>Submitted</h2>
  <dl>
    ${Object.entries(submitted)
      .map(
        ([key, value]) =>
          `<dt>${escapeHtml(key)}</dt><dd data-field="${escapeHtml(key)}">${escapeHtml(value)}</dd>`,
      )
      .join('\n    ')}
  </dl>
</section>`;

  return document(
    'Order form',
    `<h1>Order form</h1>
<form id="order-form" method="post" action="/form">
  <label>Name <input id="name" name="name" type="text" autocomplete="name" /></label>
  <label>Email <input id="email" name="email" type="email" autocomplete="email" /></label>
  <label>Password <input id="password" name="password" type="password" value="s3cr3t" autocomplete="current-password" /></label>
  <label><input id="agree" name="agree" type="checkbox" value="yes" /> Send updates</label>
  <label>Plan
    <select id="plan" name="plan">
      <option value="free">Free</option>
      <option value="pro">Pro</option>
    </select>
  </label>
  <button id="submit-order" type="submit">Submit</button>
  <button id="place-order" type="button">Place Order</button>
</form>
${submittedBlock}`,
  );
}

export function shadowPage(): string {
  return document(
    'Shadow DOM',
    `<h1>Shadow DOM</h1>
<div id="shadow-host"></div>
<script>
  const host = document.querySelector('#shadow-host');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = '<label for="shadow-name">Shadow name</label><input id="shadow-name" type="text" placeholder="Inside shadow" /><button id="shadow-action" type="button">Shadow action</button>';
</script>`,
  );
}

export function iframePage(): string {
  return document(
    'Iframe parent',
    `<h1>Iframe parent</h1>
<iframe id="child-frame" title="Fixture child" src="/iframe-child"></iframe>`,
  );
}

export function iframeChildPage(): string {
  return document(
    'Iframe child',
    `<h1>Iframe child</h1>
<label>Frame note <input id="frame-input" type="text" /></label>
<button id="frame-action" type="button">Frame action</button>`,
  );
}

export function dialogsPage(): string {
  return document(
    'Dialogs',
    `<h1>Dialogs</h1>
<button id="show-alert" type="button">Show alert</button>
<button id="show-confirm" type="button">Show confirm</button>
<button id="show-prompt" type="button">Show prompt</button>
<p id="dialog-result"></p>
<script>
  document.querySelector('#show-alert').addEventListener('click', () => {
    alert('fixture alert');
  });
  document.querySelector('#show-confirm').addEventListener('click', () => {
    const accepted = confirm('fixture confirm');
    document.querySelector('#dialog-result').textContent = String(accepted);
  });
  document.querySelector('#show-prompt').addEventListener('click', () => {
    const value = prompt('fixture prompt', 'hello');
    document.querySelector('#dialog-result').textContent = value === null ? '' : value;
  });
</script>`,
  );
}

export function uploadPage(): string {
  return document(
    'Upload',
    `<h1>Upload</h1>
<input type="file" id="file-input" multiple />
<p id="chosen-files"></p>
<script>
  document.querySelector('#file-input').addEventListener('change', (event) => {
    const input = event.currentTarget;
    const names = [...input.files].map((file) => file.name);
    document.querySelector('#chosen-files').textContent = names.join(', ');
  });
</script>`,
  );
}

export function scrollPage(): string {
  const rows = Array.from({ length: 40 }, (_, index) => {
    const number = index + 1;
    return `    <li class="row" data-index="${number}">Item ${number}</li>`;
  }).join('\n');

  return document(
    'Infinite scroll',
    `<h1>Infinite scroll</h1>
<ul id="item-list">
${rows}
</ul>
<div id="scroll-sentinel"></div>
<script>
  const list = document.querySelector('#item-list');
  let nextIndex = list.children.length + 1;
  let loading = false;

  function appendItems(count) {
    for (let offset = 0; offset < count; offset += 1) {
      const item = document.createElement('li');
      item.className = 'row';
      item.dataset.index = String(nextIndex);
      item.textContent = 'Item ' + nextIndex;
      list.appendChild(item);
      nextIndex += 1;
    }
  }

  function loadMoreIfNeeded() {
    if (loading) {
      return;
    }
    const nearBottom = window.scrollY + window.innerHeight >= document.documentElement.scrollHeight - 240;
    if (!nearBottom) {
      return;
    }
    loading = true;
    appendItems(20);
    loading = false;
  }

  window.addEventListener('scroll', loadMoreIfNeeded);
  const sentinel = document.querySelector('#scroll-sentinel');
  new IntersectionObserver((entries) => {
    if (entries.some((entry) => entry.isIntersecting)) {
      appendItems(20);
    }
  }).observe(sentinel);
</script>`,
  );
}

export function consoleAndNetworkPage(): string {
  return document(
    'Console and network',
    `<h1>Console and network</h1>
<button id="throw-error" type="button">Throw error</button>
<pre id="network-output"></pre>
<script>
  console.info('fixture info');
  console.warn('fixture warn');
  console.error('fixture error');

  document.querySelector('#throw-error').addEventListener('click', () => {
    throw new Error('uncaught fixture error');
  });

  fetch('/api/slow?delay=150')
    .then((response) => response.json())
    .then((payload) => {
      document.querySelector('#network-output').textContent = JSON.stringify(payload);
    });
</script>`,
  );
}

/** `delay` query is milliseconds. Missing or invalid values use 100. Capped at 5s. */
export function parseDelayMs(raw: string | null): number {
  if (raw === null || raw.trim() === '') {
    return 100;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 0) {
    return 100;
  }
  return Math.min(value, 5_000);
}

export function slowApiBody(delayMs: number): string {
  return JSON.stringify({ ok: true, delay: delayMs });
}

export function htmlResponse(body: string, status = 200): FixtureResponse {
  return { status, contentType: HTML, body };
}
