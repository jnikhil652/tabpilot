/**
 * Tiny fixture site for TabPilot scenario tests.
 * Binds to 127.0.0.1 on an ephemeral port. Nothing else on the machine can
 * reach it, and there is no static file root outside the pages in `./pages.ts`.
 */

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';

import {
  consoleAndNetworkPage,
  dialogsPage,
  formPage,
  htmlResponse,
  iframeChildPage,
  iframePage,
  indexPage,
  parseDelayMs,
  scrollPage,
  shadowPage,
  slowApiBody,
  uploadPage,
  type FixtureResponse,
} from './pages.js';

export interface FixtureServer {
  url: string;
  close: () => Promise<void>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
    });
    request.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    request.on('error', reject);
  });
}

function send(response: ServerResponse, payload: FixtureResponse): void {
  response.writeHead(payload.status, {
    'content-type': payload.contentType,
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload.body),
  });
  response.end(payload.body);
}

function parseSubmitted(body: string): Record<string, string> {
  const params = new URLSearchParams(body);
  const submitted: Record<string, string> = {};
  for (const [key, value] of params) {
    submitted[key] = value;
  }
  return submitted;
}

async function route(request: IncomingMessage): Promise<FixtureResponse> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const method = request.method ?? 'GET';
  const rawBody = await readBody(request);

  if (method !== 'GET' && method !== 'POST') {
    return { status: 405, contentType: 'text/plain; charset=utf-8', body: 'Method Not Allowed' };
  }

  if (url.pathname === '/api/slow') {
    const delayMs = parseDelayMs(url.searchParams.get('delay'));
    await delay(delayMs);
    return {
      status: 200,
      contentType: 'application/json; charset=utf-8',
      body: slowApiBody(delayMs),
    };
  }

  if (url.pathname === '/form' && method === 'POST') {
    return htmlResponse(formPage(parseSubmitted(rawBody)));
  }

  switch (url.pathname) {
    case '/':
      return htmlResponse(indexPage());
    case '/form':
      return htmlResponse(formPage());
    case '/shadow':
      return htmlResponse(shadowPage());
    case '/iframe':
      return htmlResponse(iframePage());
    case '/iframe-child':
      return htmlResponse(iframeChildPage());
    case '/dialogs':
      return htmlResponse(dialogsPage());
    case '/upload':
      return htmlResponse(uploadPage());
    case '/scroll':
      return htmlResponse(scrollPage());
    case '/console-and-network':
      return htmlResponse(consoleAndNetworkPage());
    default:
      return htmlResponse(documentNotFound(), 404);
  }
}

function documentNotFound(): string {
  return '<!DOCTYPE html><html><head><title>Not found</title></head><body><p>No fixture at this path</p></body></html>';
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  try {
    const payload = await route(request);
    if (!response.headersSent) {
      send(response, payload);
    }
  } catch {
    if (!response.headersSent) {
      send(response, {
        status: 500,
        contentType: 'text/plain; charset=utf-8',
        body: 'fixture error',
      });
    } else {
      response.end();
    }
  }
}

export function startFixtureServer(): Promise<FixtureServer> {
  const server = createServer((request, response) => {
    void handleRequest(request, response);
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('fixture server did not bind a TCP port'));
        return;
      }

      let closed = false;
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => {
          if (closed) {
            return Promise.resolve();
          }
          closed = true;
          return new Promise((closeResolve, closeReject) => {
            server.closeAllConnections();
            server.close((error) => {
              if (error) {
                closeReject(error);
                return;
              }
              closeResolve();
            });
          });
        },
      });
    });
  });
}
