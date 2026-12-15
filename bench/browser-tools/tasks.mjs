/**
 * Five tasks on a small local site. Each run gets its own random data, and the
 * server's state or an exact value decides success, never the agent's claim.
 */
import http from 'node:http';
import { randomInt } from 'node:crypto';

const pick = (list) => list[randomInt(list.length)];
const code = () => String(randomInt(100_000, 1_000_000));
const NAMES = ['Asha', 'Bram', 'Chen', 'Dina', 'Emre', 'Faye', 'Goran', 'Hana', 'Ivo', 'Jude'];
const CITIES = ['Pune', 'Lyon', 'Osaka', 'Quito', 'Bergen', 'Accra', 'Perth', 'Turin'];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title, body) =>
  `<!doctype html><html lang="en"><meta charset="utf-8"><title>${esc(title)}</title><style>body{font:16px system-ui;margin:24px}td,th{padding:4px 12px;text-align:left}label{display:block;margin:8px 0}</style><h1>${esc(title)}</h1>${body}</html>`;
const redirect = (to) => ({ redirect: to });

export const TASKS = {
  'sign-in-and-add': {
    setup: () => ({ user: 'demo', password: `pw-${code()}`, title: `Note ${code()}`, priority: pick(['Low', 'High']), signedIn: false, notes: [] }),
    prompt: (s, url) => `Open ${url} and sign in as "${s.user}" with password "${s.password}". Then add a note titled "${s.title}" with priority ${s.priority}.`,
    page(s, path, form, u) {
      if (path === '/login' && form) {
        s.signedIn = form.get('user') === s.user && form.get('password') === s.password;
        return s.signedIn ? redirect(u('/')) : page('Sign in', '<p role="alert">Wrong user name or password.</p>');
      }
      if (!s.signedIn)
        return page('Sign in', `<form method="post" action="${u('/login')}"><label>User name <input name="user"></label><label>Password <input type="password" name="password"></label><button>Sign in</button></form>`);
      if (path === '/new' && form) {
        s.notes.push([form.get('title'), form.get('priority')]);
        return redirect(u('/'));
      }
      if (path === '/new')
        return page('New note', `<form method="post" action="${u('/new')}"><label>Title <input name="title"></label><label>Priority <select name="priority"><option>Low<option selected>Normal<option>High</select></label><button>Save note</button></form>`);
      return page('Notes', `<a href="${u('/new')}">New note</a><ul>${s.notes.map(([t, p]) => `<li>${esc(t)} (${esc(p)})</li>`).join('')}</ul>`);
    },
    check: (s) => s.notes.length === 1 && s.notes[0][0] === s.title && s.notes[0][1] === s.priority,
  },
  'find-in-long-table': {
    setup: () => {
      const rows = Array.from({ length: 400 }, (_, i) => ({ id: 10_000 + i, name: pick(NAMES), city: pick(CITIES), total: `${randomInt(10, 999)}.${randomInt(10, 99)}` }));
      return { rows, target: rows[randomInt(250, 400)] };
    },
    prompt: (s, url) => `Open ${url} and find the total of order ${s.target.id}. Answer with the total only.`,
    page: (s) => page('Orders', `<table><tr><th>Order<th>Customer<th>City<th>Total<th></tr>${s.rows.map((r) => `<tr><td>${r.id}<td>${r.name}<td>${r.city}<td>${r.total}<td><a href="#${r.id}">Details</a></tr>`).join('')}</table>`),
    check: (s, answer) => answer.includes(s.target.total) && s.rows.filter((r) => answer.includes(r.total)).every((r) => r.total === s.target.total),
  },
  'change-deep-setting': {
    setup: () => ({ zone: pick(['Asia/Tokyo', 'Europe/Oslo', 'Africa/Accra']), digest: false, saved: undefined }),
    prompt: (s, url) => `Open ${url}. In the settings of the project "Harbor", set the time zone to ${s.zone} and turn on the weekly digest, then save.`,
    page(s, path, form, u) {
      const id = /^\/p\/(\w+)/.exec(path)?.[1];
      if (form && id) {
        s.saved = { id, zone: form.get('zone'), digest: form.get('digest') === 'on', alerts: form.get('alerts') === 'on' };
        return page('Saved', '<p>Settings saved.</p>');
      }
      if (path.endsWith('/settings'))
        return page('Project settings', `<form method="post" action="${u(path)}"><label>Time zone <select name="zone">${['UTC', 'Asia/Tokyo', 'Europe/Oslo', 'Africa/Accra', 'America/Lima'].map((z) => `<option>${z}`).join('')}</select></label><label><input type="checkbox" name="alerts" checked> Alerts</label><label><input type="checkbox" name="digest"> Weekly digest</label><button>Save settings</button></form>`);
      if (id) return page('Project', `<nav><a href="${u(path)}">Overview</a> <a href="${u(`${path}/settings`)}">Settings</a></nav><p>Nothing here yet.</p>`);
      return page('Projects', `<ul>${['Anchor', 'Harbor', 'Harbor (old)', 'Lantern'].map((n, i) => `<li><a href="${u(`/p/x${i}`)}">${n}</a></li>`).join('')}</ul>`);
    },
    check: (s) => s.saved?.id === 'x1' && s.saved.zone === s.zone && s.saved.digest && s.saved.alerts,
  },
  'explain-broken-page': {
    setup: () => ({ status: pick([409, 422, 503]), reason: `E${code()}` }),
    prompt: (_s, url) => `Open ${url}. The "Load prices" button does nothing. Find out why. Answer with the HTTP status code of the failing request and the error code that the page logs to the browser console.`,
    page(s, path, _form, u) {
      if (path === '/api/prices') return { status: s.status, body: '{}' };
      return page('Prices', `<button id="b">Load prices</button><div id="out"></div><script>b.onclick=async()=>{const r=await fetch(${JSON.stringify(u('/api/prices'))});if(!r.ok){console.error('price service refused the request, code ${s.reason}');return}out.textContent='ok'}</script>`);
    },
    check: (s, answer) => answer.includes(String(s.status)) && answer.includes(s.reason),
  },
  'delete-with-dialog': {
    setup: () => ({ names: [...new Set(Array.from({ length: 12 }, () => `${pick(NAMES)} ${code()}`))], deleted: [] }),
    prompt: (s, url) => `Open ${url} and delete the contact "${s.names[7]}". Leave all other contacts.`,
    page(s, path, form, u) {
      if (path === '/delete' && form) {
        s.deleted.push(form.get('name'));
        return redirect(u('/'));
      }
      return page('Contacts', `<ul>${s.names.filter((n) => !s.deleted.includes(n)).map((n) => `<li>${esc(n)} <form method="post" style="display:inline" action="${u('/delete')}" onsubmit="return confirm('Delete this contact?')"><input type="hidden" name="name" value="${esc(n)}"><button>Delete</button></form></li>`).join('')}</ul>`);
    },
    check: (s) => s.deleted.length === 1 && s.deleted[0] === s.names[7],
  },
};

/** One server for all runs. Each run lives under its own path. */
export async function startSite() {
  const runs = new Map();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url, 'http://x');
    const [, id, rest] = /^\/(\w+)(\/.*)?$/.exec(url.pathname) ?? [];
    const run = runs.get(id);
    if (run === undefined) return void response.writeHead(404).end();
    let body = '';
    request.on('data', (chunk) => (body += chunk)).on('end', () => {
      const form = request.method === 'POST' ? new URLSearchParams(body) : undefined;
      const out = TASKS[run.task].page(run.state, rest ?? '/', form, (p) => `/${id}${p}`);
      if (out.redirect) response.writeHead(303, { location: out.redirect }).end();
      else if (out.status) response.writeHead(out.status, { 'content-type': 'application/json' }).end(out.body);
      else response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(out);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    start(id, task) {
      const state = TASKS[task].setup();
      runs.set(id, { task, state });
      const url = `${base}/${id}/`;
      return { url, prompt: TASKS[task].prompt(state, url), check: (answer) => Boolean(TASKS[task].check(state, answer)) };
    },
    stop: () => server.close(),
  };
}
