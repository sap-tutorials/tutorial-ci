import { test, expect, vi, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkLinks, extractLinks, isPublicAddress, requestPublicUrl, writeLinkReport } from '../scripts/check-links.js';
import { normalizeFindings } from '../scripts/normalize-findings.js';
const config = JSON.parse(readFileSync(new URL('../config/links.json', import.meta.url), 'utf8'));
const temporary = resolve('.quiet-logs/link-tests'); mkdirSync(temporary, { recursive: true });
const roots = [];
function fixture(files) {
  const root = mkdtempSync(join(temporary, 'case-')); roots.push(root);
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content);
  return root;
}
afterAll(() => { for (const root of roots) {
  if (!root.startsWith(temporary + '/')) {
    if (!root.startsWith(temporary + '\\')) throw new Error('Unsafe cleanup target');
  }
  rmSync(root, { recursive: true, force: true });
} });

test('extracts balanced/escaped Markdown destinations, references, images, HTML and bare URLs', () => {
  const source = [
    '[inline](https://example.org/a_(b))',
    '[escaped](https://example.org/a\\(b\\))',
    '![image](<image with spaces.png>)',
    '[label][Ref] [Ref][] [Ref]',
    '[Ref]: https://example.org/reference "title"',
    '<a href="https://example.org/?a=1&amp;b=2">link</a>',
    '<img src="image.png"> <https://example.org/auto>',
    'See https://example.org/bare).',
  ].join('\n');
  const links = extractLinks(source);
  expect(links.map(link => link.url)).toEqual(expect.arrayContaining([
    'https://example.org/a_(b)', 'https://example.org/a(b)', 'image with spaces.png',
    'https://example.org/reference', 'https://example.org/?a=1&b=2', 'image.png',
    'https://example.org/auto', 'https://example.org/bare',
  ]));
  expect(links.some(link => link.url.includes('\\'))).toBe(false);
  expect(links.find(link => link.url.includes('reference')).line).toBe(4);
});
test('checks metadata URLs while ignoring fenced/inline code, comments and unused references', () => {
  const tick = String.fromCharCode(96);
  const source = ['---', 'url: https://example.org/frontmatter', '---',
    tick.repeat(3) + 'js', 'https://example.org/fenced', tick.repeat(3),
    tick + 'https://example.org/inline' + tick, '<!-- https://example.org/comment -->',
    '[unused]: https://example.org/unused', '[visible](https://example.org/visible)',
  ].join('\n');
  expect(extractLinks(source).map(link => link.url)).toEqual(expect.arrayContaining(['https://example.org/frontmatter', 'https://example.org/visible']));
  expect(extractLinks(source)).toHaveLength(2);
});
test.each(['127.0.0.1', '10.1.2.3', '172.16.1.2', '192.168.1.1', '169.254.169.254',
  '100.64.1.1', '0.0.0.0', '224.0.0.1', '::1', 'fc00::1', 'fe80::1', '::ffff:127.0.0.1',
  '::ffff:7f00:1', '2001:0db8::1', '2002:7f00:1::1'])('blocks non-public address %s', address => {
  expect(isPublicAddress(address)).toBe(false);
});
test.each(['8.8.8.8', '140.82.114.4', '192.0.78.17', '192.0.0.9', '2606:4700::1111', '::ffff:808:808'])('accepts public address %s', address => {
  expect(isPublicAddress(address)).toBe(true);
});
test.each(['http://127.1/', 'http://2130706433/', 'http://[::ffff:7f00:1]/', 'https://public.example/'])('never connects to a private DNS result: %s', async url => {
  const request = vi.fn(), lookup = vi.fn(async () => [{ address: '127.0.0.1', family: 4 }]);
  await expect(requestPublicUrl(url, { timeoutMs: 100, lookup, request })).rejects.toMatchObject({ code: 'UNSAFE_URL' });
  expect(request).not.toHaveBeenCalled();
});
test('pins a validated DNS address to the socket, retains TLS hostname, and sends no credentials', async () => {
  const lookup = vi.fn(async () => [{ address: '8.8.8.8', family: 4 }]);
  const request = vi.fn((url, options, callback) => {
    expect(url.hostname).toBe('public.example'); expect(options.agent).toBe(false); expect(options.rejectUnauthorized).toBe(true);
    expect(options.headers).toEqual({ 'User-Agent': 'sap-tutorials-link-checker', Accept: '*/*' });
    options.lookup('public.example', {}, (error, address, family) => {
      expect(error).toBeNull(); expect(address).toBe('8.8.8.8'); expect(family).toBe(4);
    });
    const req = new EventEmitter();
    req.end = () => callback({ statusCode: 200, headers: {}, destroy: vi.fn() }); return req;
  });
  expect(await requestPublicUrl('https://public.example/path', { timeoutMs: 100, lookup, request })).toEqual({ status: 200, location: undefined });
  expect(lookup).toHaveBeenCalledTimes(1);
});
test('bounds a stalled DNS lookup by the request timeout', async () => {
  await expect(requestPublicUrl('https://public.example/', {
    timeoutMs: 15, lookup: () => new Promise(() => {}), request: vi.fn(),
  })).rejects.toHaveProperty('name', 'TimeoutError');
});
test('checks local files and handles spaces/metacharacters without shell interpretation', async () => {
  const name = 'tutorial $(command); space.md';
  const root = fixture({ [name]: '[ok](asset%20name.png) [missing](gone.png) [route](/tutorials/site) [anchor](#step)', 'asset name.png': '' });
  const request = vi.fn(); const report = await checkLinks([name], { root, config, request });
  expect(request).not.toHaveBeenCalled();
  expect(report.fail_map[name]).toEqual([{ url: 'gone.png', line: 1, status: 'Local link target is missing' }]);
});
test('rejects changed-file traversal and skips local destinations outside the workspace', async () => {
  const root = fixture({ 'a.md': '[escape](../../outside.txt)' });
  await expect(checkLinks(['../outside.md'], { root, config })).rejects.toThrow('Invalid changed Markdown path');
  const report = await checkLinks(['a.md'], { root, config, request: vi.fn() });
  expect(report.fail_map).toEqual({}); expect(report.summary.blocked).toBe(1);
});
test('does not follow source or local-link junctions outside the repository', async () => {
  const root = fixture({ 'a.md': '[escape](escape/image.png)' });
  const outside = fixture({ 'image.png': '', 'source.md': '[external](https://example.org/)' });
  symlinkSync(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  const report = await checkLinks(['a.md'], { root, config, request: vi.fn() });
  expect(report.fail_map).toEqual({}); expect(report.summary.blocked).toBe(1);
  await expect(checkLinks(['escape/source.md'], { root, config })).rejects.toThrow('Markdown symlink escapes the workspace');
});
test('handles malformed delimiter-heavy Markdown without network candidates or backtracking', () => {
  const tick = String.fromCharCode(96);
  const source = 'paragraph ' + tick.repeat(10000) + '\n' + ']('.repeat(50000) + '\n' + '<!--'.repeat(20000);
  expect(extractLinks(source)).toEqual([]);
});
test('parses one MiB of opening brackets within a bounded subprocess deadline', () => {
  const moduleUrl = new URL('../scripts/check-links.js', import.meta.url).href;
  const code = 'import {extractLinks} from ' + JSON.stringify(moduleUrl) + '; if(extractLinks("[".repeat(1024*1024)).length) process.exit(1);';
  expect(() => execFileSync(process.execPath, ['--input-type=module', '-e', code], { timeout: 3000, stdio: 'pipe' })).not.toThrow();
});
test.each(['backtick', 'tilde'])('requires a whitespace-only closing %s fence', type => {
  const fence = type === 'tilde' ? '~~~' : String.fromCharCode(96).repeat(3);
  const source = [fence + 'text', fence + 'not-a-close', 'https://example.org/code', fence, 'https://example.org/visible'].join('\n');
  expect(extractLinks(source).map(link => link.url)).toEqual(['https://example.org/visible']);
});
test('uses the first duplicate reference definition', () => {
  const source = '[link][ref]\n[ref]: https://example.org/first\n[ref]: https://example.org/second';
  expect(extractLinks(source).map(link => link.url)).toEqual(['https://example.org/first']);
});
test('CLI accepts Unicode paths through the NUL-delimited Git transport', () => {
  const root = fixture({ 'café.md': '[asset](asset.png)', 'asset.png': '', 'changed-links.bin': 'café.md\0' });
  const script = fileURLToPath(new URL('../scripts/check-links.js', import.meta.url));
  execFileSync(process.execPath, [script], { cwd: root, env: { ...process.env, CHANGED_FILES_PATH: 'changed-links.bin', LINK_REPORT_PATH: 'ly.json' }, stdio: 'pipe' });
  const report = JSON.parse(readFileSync(join(root, 'ly.json'), 'utf8'));
  expect(report.fail_map).toEqual({}); expect(report.summary.files).toBe(1);
});
test('CLI failure replaces a stale report and normalization ignores unsuccessful checks', () => {
  const stale = { fail_map: { 'old.md': [{ url: 'https://example.org/stale', status: '404' }] } };
  const root = fixture({ 'ly.json': JSON.stringify(stale), 'changed-links.bin': '../outside.md\0' });
  const script = fileURLToPath(new URL('../scripts/check-links.js', import.meta.url));
  expect(() => execFileSync(process.execPath, [script], { cwd: root, env: { ...process.env, CHANGED_FILES_PATH: 'changed-links.bin', LINK_REPORT_PATH: 'ly.json' }, stdio: 'pipe' })).toThrow();
  const fresh = JSON.parse(readFileSync(join(root, 'ly.json'), 'utf8'));
  expect(fresh.fail_map).toEqual({}); expect(fresh.summary.incomplete).toBe(1);
  writeFileSync(join(root, 'ly.json'), JSON.stringify(stale));
  const normalize = fileURLToPath(new URL('../scripts/normalize-findings.js', import.meta.url));
  const output = execFileSync(process.execPath, [normalize, 'ml.json', 'gl.json', 'ly.json', 'content.json', 'sp.json'], {
    cwd: root, env: { ...process.env, LINK_REPORT_READY: 'false' }, encoding: 'utf8', stdio: 'pipe',
  });
  expect(JSON.parse(output)).toEqual([]);
});
test('writes a valid report atomically and rejects output paths outside the root', () => {
  const root = fixture({ 'ly.json': 'old' }); const report = { fail_map: {}, summary: { checked: 1 } };
  writeLinkReport(report, 'ly.json', root);
  expect(JSON.parse(readFileSync(join(root, 'ly.json'), 'utf8'))).toEqual(report);
  expect(() => writeLinkReport(report, '../outside.json', root)).toThrow('Link report must be a file');
});
test('preserves configured exclusions and skips unsupported/credential-bearing URLs', async () => {
  const root = fixture({ 'a.md': '[a](https://x.cfapps.eu10.hana.ondemand.com/) [b](https://api.sap.com/a) [c](http://localhost/a) [d](mailto:a@example.org) [e](https://user:password@example.org/)' });
  const request = vi.fn(); const report = await checkLinks(['a.md'], { root, config, request });
  expect(request).not.toHaveBeenCalled(); expect(report.fail_map).toEqual({});
});
test.each([200, 206, 429])('preserves accepted status %s without retries', async status => {
  const root = fixture({ 'a.md': '[link](https://example.org/)' }); const request = vi.fn(async () => ({ status }));
  const report = await checkLinks(['a.md'], { root, config, request });
  expect(report.fail_map).toEqual({}); expect(request).toHaveBeenCalledTimes(1);
});
test('retries transient failures twice and deduplicates requests across files', async () => {
  const root = fixture({ 'a.md': '[a](https://example.org/)', 'b.md': '[b](https://example.org/#section)' });
  const request = vi.fn().mockResolvedValueOnce({ status: 503 }).mockResolvedValueOnce({ status: 502 }).mockResolvedValue({ status: 200 });
  const report = await checkLinks(['a.md', 'b.md'], { root, config, request });
  expect(report.fail_map).toEqual({}); expect(request).toHaveBeenCalledTimes(3); expect(report.summary.checked).toBe(1);
});
test('follows relative redirects and bounds redirect loops', async () => {
  const root = fixture({ 'a.md': '[link](https://example.org/a)' });
  const request = vi.fn(async url => url.pathname === '/a' ? { status: 302, location: '/b' } : { status: 200 });
  expect((await checkLinks(['a.md'], { root, config, request })).fail_map).toEqual({});
  const loop = vi.fn(async () => ({ status: 301, location: '/a' }));
  const report = await checkLinks(['a.md'], { root, config, request: loop });
  expect(loop).toHaveBeenCalledTimes(6); expect(report.fail_map['a.md'][0].status).toContain('Redirect limit');
});
test('revalidates redirects and blocks a redirected private address before a connection', async () => {
  const root = fixture({ 'a.md': '[link](https://public.example/a)' }); let connections = 0;
  const request = async (url, options) => requestPublicUrl(url, { ...options,
    lookup: async hostname => [{ address: hostname === 'public.example' ? '8.8.8.8' : '127.0.0.1', family: 4 }],
    request: (_url, _options, callback) => { connections++; const req = new EventEmitter();
      req.end = () => callback({ statusCode: 302, headers: { location: 'http://127.0.0.1/' }, destroy: vi.fn() }); return req;
    },
  });
  const report = await checkLinks(['a.md'], { root, config, request });
  expect(connections).toBe(1); expect(report.fail_map).toEqual({}); expect(report.summary.blocked).toBe(1);
});
test('enforces URL/file caps and reports incomplete work separately', async () => {
  const root = fixture({ 'a.md': Array.from({ length: 5 }, (_, i) => '[x](https://example.org/' + i + ')').join('\n'), 'b.md': '[x](https://example.org/extra)' });
  const request = vi.fn(async () => ({ status: 200 }));
  const report = await checkLinks(['a.md', 'b.md'], { root, config: { ...config, maxUrls: 3, maxFiles: 1 }, request });
  expect(request).toHaveBeenCalledTimes(3); expect(report.summary.incomplete).toBe(3); expect(report.fail_map).toEqual({});
});
test('reports overlong destinations as incomplete instead of verified links', async () => {
  const root = fixture({ 'a.md': '[link](https://example.org/' + 'x'.repeat(9000) + ')' });
  const request = vi.fn(); const report = await checkLinks(['a.md'], { root, config, request });
  expect(request).not.toHaveBeenCalled(); expect(report.fail_map).toEqual({});
  expect(report.summary.incomplete).toBeGreaterThan(0);
});
test('bounds concurrency and preserves notice-level findings with source lines', async () => {
  const root = fixture({ 'a.md': Array.from({ length: 9 }, (_, i) => '[x](https://example.org/' + i + ')').join('\n') }); let active = 0, peak = 0;
  const request = async () => { active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 5)); active--; return { status: 404 }; };
  const report = await checkLinks(['a.md'], { root, config: { ...config, concurrency: 3 }, request });
  expect(peak).toBe(3);
  const findings = normalizeFindings({ lychee: report });
  expect(findings).toHaveLength(9); expect(findings.every(f => f.severity === 'notice' && f.rule === 'broken-link')).toBe(true);
  expect(findings.map(f => f.line).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
});
