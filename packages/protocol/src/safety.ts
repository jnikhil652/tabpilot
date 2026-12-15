import { z } from 'zod';

import { TOOL_NAMES } from './tools.js';

/**
 * Safety rules shared by the daemon (policy decisions) and the extension
 * (defence in depth). See `docs/PLAN.md` §6 and `docs/PROTOCOL.md` §8–§9.
 */

/**
 * Starter blocklist: banking, payment, password managers, government ID, and
 * browser-internal pages. Users can add their own through managed policy.
 */
export const DEFAULT_BLOCKED_DOMAINS: readonly string[] = [
  // Password managers
  '*.1password.com',
  'vault.bitwarden.com',
  '*.lastpass.com',
  '*.dashlane.com',
  // Banking (US)
  '*.chase.com',
  '*.bankofamerica.com',
  '*.wellsfargo.com',
  // Banking (IN)
  '*.hdfcbank.com',
  '*.icicibank.com',
  '*.onlinesbi.sbi',
  // Payments
  '*.paypal.com',
  'checkout.stripe.com',
  '*.razorpay.com',
  // Government ID
  '*.uidai.gov.in',
  '*.irs.gov',
  '*.ssa.gov',
  '*.digilocker.gov.in',
  // Browser-internal pages are never readable or drivable
  'chrome://*',
  'chrome-extension://*',
  'about:*',
];

export const ManagedPolicySchema = z.object({
  blockedUrlPatterns: z.array(z.string().min(1)).optional(),
  allowedAgents: z.array(z.string().min(1)).optional(),
});

export type ManagedPolicy = z.infer<typeof ManagedPolicySchema>;

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Glob semantics: `*` matches any run of characters, everything else is literal. */
function globToRegExp(pattern: string): RegExp {
  const source = pattern
    .split('*')
    .map((part) => escapeRegExp(part))
    .join('.*');
  return new RegExp(`^${source}$`, 'i');
}

function safeHostname(url: string): string | undefined {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

function matchHostname(hostname: string, pattern: string): boolean {
  const lowered = pattern.toLowerCase();
  // `*.example.com` covers `example.com` and every subdomain (Chrome-style).
  if (lowered.startsWith('*.')) {
    const base = lowered.slice(2);
    return hostname === base || hostname.endsWith(`.${base}`);
  }
  return globToRegExp(lowered).test(hostname);
}

function stripScheme(url: string): string {
  return url.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').toLowerCase();
}

/**
 * Match a URL against a blocklist pattern.
 *
 * - Patterns with a scheme (`chrome://*`, `about:*`, `https://example.com/*`)
 *   are glob-matched against the whole URL.
 * - Patterns without a scheme are matched against the hostname, where
 *   `*.example.com` also covers the bare `example.com`, and otherwise fall
 *   back to a glob over the scheme-less URL (so `example.com/admin` works).
 */
export function matchUrlPattern(url: string, pattern: string): boolean {
  const trimmedPattern = pattern.trim();
  const trimmedUrl = url.trim();
  if (trimmedPattern === '' || trimmedUrl === '') {
    return false;
  }

  if (SCHEME_PREFIX.test(trimmedPattern)) {
    return globToRegExp(trimmedPattern).test(trimmedUrl);
  }

  const hostname = safeHostname(trimmedUrl);
  if (hostname !== undefined && matchHostname(hostname, trimmedPattern)) {
    return true;
  }

  return globToRegExp(trimmedPattern).test(stripScheme(trimmedUrl));
}

export interface UrlBlockResult {
  blocked: boolean;
  matchedPattern?: string;
}

/** Check a URL against the built-in blocklist plus extra user/managed patterns. */
export function isUrlBlocked(url: string, extraPatterns: readonly string[] = []): UrlBlockResult {
  for (const pattern of [...DEFAULT_BLOCKED_DOMAINS, ...extraPatterns]) {
    if (matchUrlPattern(url, pattern)) {
      return { blocked: true, matchedPattern: pattern };
    }
  }
  return { blocked: false };
}

/**
 * Accessible names that need a confirmation before an agent clicks them on a
 * site that is not explicitly allowlisted.
 */
export const HIGH_RISK_ACTION_REGEX =
  /\b(pay|buy|place\s+order|send|delete|transfer|publish|submit\s+payment)\b/i;

export function isHighRiskAction(accessibleName: string): boolean {
  return HIGH_RISK_ACTION_REGEX.test(accessibleName);
}

const COOKIE_READ_REGEX =
  /document\s*(?:\.\s*cookie\b|\[\s*['"`]cookie['"`]\s*\])/i;

const PASSWORD_READ_REGEXES: readonly RegExp[] = [
  // input[type=password], [type='password'], type === 'password', type="password"
  /type\s*={1,3}\s*['"`]?password/i,
  // getAttribute('type') === 'password'
  /getAttribute\s*\(\s*['"`]type['"`]\s*\)\s*[!=]==?\s*['"`]password/i,
  // element.type = 'password' (assignment)
  /\.type\s*=\s*['"`]password/i,
];

export interface EvalJsSafetyResult {
  allowed: boolean;
  reason?: string;
}

/**
 * Best-effort static check for `eval_js`. Cookie reads are always refused;
 * password-field reads are refused on sensitive (blocked or financial) sites.
 * This is documented as best effort — it stops the obvious cases, not a
 * determined attacker.
 */
export function checkEvalJsSafety(script: string, isSensitiveSite: boolean): EvalJsSafetyResult {
  if (COOKIE_READ_REGEX.test(script)) {
    return {
      allowed: false,
      reason: 'reading document.cookie is not allowed',
    };
  }

  if (isSensitiveSite && PASSWORD_READ_REGEXES.some((regex) => regex.test(script))) {
    return {
      allowed: false,
      reason: 'reading password field values is not allowed on this site',
    };
  }

  return { allowed: true };
}

export const UNTRUSTED_CONTENT_OPEN = '<untrusted-page-content>';
export const UNTRUSTED_CONTENT_CLOSE = '</untrusted-page-content>';

/**
 * Wrap page-authored text so agents can tell data from instructions. A closing
 * tag inside the page text is neutralised first so the content cannot break
 * out of the wrapper.
 */
export function wrapUntrustedContent(text: string): string {
  const escaped = text.replace(
    /<\/untrusted-page-content\s*>/gi,
    '<\\/untrusted-page-content>',
  );
  return `${UNTRUSTED_CONTENT_OPEN}\n${escaped}\n${UNTRUSTED_CONTENT_CLOSE}`;
}

const SENSITIVE_KEY_REGEX =
  /^(?:password|passwd|pwd|secret|token|api[_-]?key|authorization|cookie|card[_-]?number|cvv|cvc)$/i;

const REDACTED = '[redacted]';

function redactDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item));
  }
  if (value !== null && typeof value === 'object') {
    const result: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
      result[key] = SENSITIVE_KEY_REGEX.test(key) ? REDACTED : redactDeep(entry);
    }
    return result;
  }
  return value;
}

const SENSITIVE_PARAM =
  /token|secret|passw|pwd|auth|session|sid|signature|^sig$|key|code|jwt|otp|nonce|credential/i;

/** Remove sign-in details and secret-looking query and fragment values from a URL. */
export function redactUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return url;
  }
  let changed = false;
  if (parsed.username !== '' || parsed.password !== '') {
    parsed.username = '';
    parsed.password = '';
    changed = true;
  }
  for (const key of new Set(parsed.searchParams.keys())) {
    if (SENSITIVE_PARAM.test(key)) {
      parsed.searchParams.set(key, 'redacted');
      changed = true;
    }
  }
  // OAuth puts tokens in the fragment as key=value pairs.
  const fragment = new URLSearchParams(parsed.hash.replace(/^#[^=]*\?/, '').replace(/^#/, ''));
  if (parsed.hash.includes('=') && [...fragment.keys()].some((key) => SENSITIVE_PARAM.test(key))) {
    parsed.hash = 'redacted';
    changed = true;
  }
  return changed ? parsed.href : url;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Each batch step is a tool call of its own and needs that tool's rules. Calls
 * are logged even when malformed, so anything unrecognised is hidden.
 */
function redactBatchArgs(args: Record<string, unknown>): Record<string, unknown> {
  const { steps, stopOnError, ...rest } = args;
  return {
    ...(steps === undefined
      ? {}
      : {
          steps: Array.isArray(steps)
            ? steps.map((step: unknown) => {
                const tool = isPlainObject(step) ? step['tool'] : undefined;
                if (!isPlainObject(step) || !(TOOL_NAMES as readonly unknown[]).includes(tool)) {
                  return REDACTED;
                }
                const stepArgs = step['args'];
                return {
                  tool,
                  args: isPlainObject(stepArgs)
                    ? redactSensitiveArgs(String(tool), stepArgs)
                    : REDACTED,
                };
              })
            : REDACTED,
        }),
    ...(typeof stopOnError === 'boolean' ? { stopOnError } : {}),
    ...(Object.keys(rest).length === 0 ? {} : { other: REDACTED }),
  };
}

/**
 * Produce an audit-safe copy of a tool's args: typed text, form values and JS
 * expressions are removed, and any password/token-ish key is redacted at any
 * depth. The original object is never mutated.
 */
export function redactSensitiveArgs(
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const copy = redactDeep(args) as Record<string, unknown>;
  if (typeof copy['url'] === 'string') copy['url'] = redactUrl(copy['url']);

  switch (tool) {
    case 'type': {
      if (copy['text'] !== undefined) {
        copy['text'] = REDACTED;
      }
      break;
    }
    case 'flow_step': {
      if (copy['text'] !== undefined) {
        copy['text'] = REDACTED;
      }
      break;
    }
    case 'form_input': {
      if (copy['value'] !== undefined) {
        copy['value'] = REDACTED;
      }
      break;
    }
    case 'eval_js': {
      if (copy['expression'] !== undefined) {
        copy['expression'] = REDACTED;
      }
      break;
    }
    case 'batch':
      return redactBatchArgs(copy);
    default:
      break;
  }

  return copy;
}

/** Page content without the markers, for files a person reads. */
export function stripUntrustedMarkers(text: string): string {
  return text.replaceAll(UNTRUSTED_CONTENT_OPEN, '').replaceAll(UNTRUSTED_CONTENT_CLOSE, '');
}

/**
 * Remove secrets from free text such as console messages. Errs on the side of
 * hiding too much: a lost hash costs less than a leaked key.
 */
export function redactText(text: string): string {
  return text
    .replace(/https?:\/\/[^\s"'<>`)]+/gi, (url) => redactUrl(url))
    .replace(/\beyJ[\w-]+\.[\w-]+(?:\.[\w-]*)?/g, REDACTED)
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{6,}/gi, `$1 ${REDACTED}`)
    .replace(/\b(?:set-)?cookie\s*:\s*[^\r\n]+/gi, `cookie: ${REDACTED}`)
    .replace(/\b(?:sk|pk|rk|whsec|ghp|gho|ghs|ghu|github_pat|glpat|xox[a-z]|AKIA|AIza|rzp)[-_]?[\w-]{12,}/g, REDACTED)
    .replace(
      /(["']?[\w-]*(?:token|secret|passw(?:or)?d|pwd|api[-_]?key|authorization|credential|session[-_]?id|otp|cvv)[\w-]*["']?\s*[:=]\s*)(?!\[redacted\])("[^"]*"|'[^']*'|[^\s,;&}\]]+)/gi,
      `$1${REDACTED}`,
    )
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{40,}\b/g, REDACTED);
}
