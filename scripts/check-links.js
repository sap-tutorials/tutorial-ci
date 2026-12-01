import { readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import http from 'node:http';
import https from 'node:https';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const blank = text => text.replace(/[^\n]/g, ' ');
const key = text => text.trim().replace(/\s+/g, ' ').toLowerCase();
function maskRanges(text, ranges) {
  const parts = []; let cursor = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (end <= cursor) continue;
    parts.push(text.slice(cursor, Math.max(cursor, start)), blank(text.slice(Math.max(cursor, start), end)));
    cursor = end;
  }
  parts.push(text.slice(cursor)); return parts.join('');
}
function maskCommentsAndCode(text) {
  const comments = []; let cursor = 0, start;
  while ((start = text.indexOf('<!--', cursor)) >= 0) {
    const close = text.indexOf('-->', start + 4), end = close < 0 ? text.length : close + 3;
    comments.push([start, end]); cursor = end;
  }
  text = maskRanges(text, comments);
  const runs = [...text.matchAll(/\x60+/g)].map(match => ({ start: match.index, length: match[0].length }));
  const next = new Map(), ranges = [];
  for (let i = runs.length - 1; i >= 0; i--) { runs[i].next = next.get(runs[i].length); next.set(runs[i].length, i); }
  for (let i = 0; i < runs.length; i++) {
    if (runs[i].next === undefined) continue;
    const close = runs[runs[i].next]; ranges.push([runs[i].start, close.start + close.length]); i = runs[i].next;
  }
  return maskRanges(text, ranges);
}
function decode(text) {
  return text.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(x[0-9a-f]+|[0-9]+);/gi, (all, number) => {
      const code = number[0].toLowerCase() === 'x' ? parseInt(number.slice(1), 16) : Number(number);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all;
    }).replace(/\\([\\()[\]<>])/g, '$1');
}
/** Markdown destinations, references, bare URLs and HTML href/src; code is ignored. */
export function extractLinks(source, { onSkipped = () => {} } = {}) {
  let text = source;
  let fence;
  text = text.split('\n').map(line => {
    const marker = line.match(/^ {0,3}(\x60{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !line.slice(marker[0].length).trim()) fence = undefined;
      return blank(line);
    }
    if (marker) { fence = marker[1]; return blank(line); }
    return line;
  }).join('\n');
  text = maskCommentsAndCode(text);
  const links = [], definitions = new Map(), destinations = [], seen = new Set(), newlines = [-1];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) newlines.push(i);
  const add = (url, index) => {
    if (!url) return;
    if (url.length > 8192) { onSkipped(); return; }
    let low = 0, high = newlines.length;
    while (low < high) { const middle = (low + high) >> 1; if (newlines[middle] < index) low = middle + 1; else high = middle; }
    url = decode(url); const id = url + '\0' + low;
    if (!seen.has(id)) { seen.add(id); links.push({ url, line: low }); }
  };
  for (const match of text.matchAll(/^ {0,3}\[([^\]\n]+)\]:[ \t]*(?:<([^>\n]+)>|([^\s]+))/gm)) {
    if (!definitions.has(key(match[1]))) definitions.set(key(match[1]), match[2] || match[3]);
    destinations.push([match.index, match.index + match[0].length]);
  }
  let processedUntil = 0;
  for (const match of text.matchAll(/\]\(/g)) {
    if (match.index < processedUntil) continue;
    let index = match.index + 2;
    while (/\s/.test(text[index] || '') && index < text.length) index++;
    const start = index;
    if (text[index] === '<') {
      const end = text.indexOf('>', index + 1);
      if (end >= 0 && end - start <= 8192) { add(text.slice(index + 1, end), start); destinations.push([start, end + 1]); }
    } else {
      let depth = 0;
      for (; index < text.length && index - start <= 8192; index++) {
        if (text[index] === '\\') { index++; continue; }
        if (text[index] === '(') depth++;
        if (text[index] === ')') { if (!depth) break; depth--; }
        if (!depth && /\s/.test(text[index])) break;
      }
      processedUntil = index;
      if (!depth && (text[index] === ')' || /^(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/.test(text.slice(index, index + 8192)))) {
        add(text.slice(start, index), start); destinations.push([start, index]);
      }
    }
  }
  const brackets = [];
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\\') { i++; continue; }
    if (text[i] === '[') { brackets.push(i); continue; }
    if (text[i] !== ']' || !brackets.length) continue;
    const start = brackets.pop(), labelEnd = i;
    if (text[i + 1] === ':' || text[i + 1] === '(') continue;
    let reference;
    if (text[i + 1] === '[') {
      const end = text.indexOf(']', i + 2);
      if (end < 0 || end - i > 1001) continue;
      reference = text.slice(i + 2, end); i = end;
    }
    if (!reference) {
      if (labelEnd - start > 1000) continue;
      reference = text.slice(start + 1, labelEnd);
    }
    add(definitions.get(key(reference)), start);
  }
  for (const match of text.matchAll(/(?:href|src)\s*=\s*(['"])(.*?)\1/gi)) {
    add(match[2], match.index); destinations.push([match.index, match.index + match[0].length]);
  }
  const bare = maskRanges(text, destinations);
  for (const match of bare.matchAll(/https?:[/][/][^\s<>"'\x60]+/g)) {
    let url = match[0].replace(/[.,;!?]+$/, '');
    for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
      while (url.endsWith(close) && url.split(close).length > url.split(open).length) url = url.slice(0, -1);
    }
    add(url, match.index);
  }
  return links;
}

/** DNS results are checked and bound to the socket, including every redirect destination. */
export function isPublicAddress(address) {
  const value = address.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIP(value) === 4) {
    const [a, b, c, d] = value.split('.').map(Number);
    return !(a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || (b === 0 && (c === 2 || (c === 0 && ![9, 10].includes(d)))))) || (a === 100 && b >= 64 && b <= 127) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) || (a === 203 && b === 0 && c === 113));
  }
  if (isIP(value) === 6) {
    const normalized = new URL('http://[' + value + ']/').hostname.slice(1, -1);
    if (normalized.startsWith('::ffff:')) {
      const mapped = normalized.slice(7);
      if (isIP(mapped) === 4) return isPublicAddress(mapped);
      const groups = mapped.split(':');
      if (groups.length !== 2) return false;
      const high = parseInt(groups[0], 16), low = parseInt(groups[1], 16);
      return isPublicAddress([high >> 8, high & 255, low >> 8, low & 255].join('.'));
    }
    return /^[23]/.test(normalized) && !normalized.startsWith('2001:db8:') &&
      !normalized.startsWith('2001:0:') && !normalized.startsWith('2001::') && !normalized.startsWith('2002:');
  }
  return false;
}
function unsafe(message) { return Object.assign(new Error(message), { code: 'UNSAFE_URL' }); }
async function abortable(promise, signal) {
  if (signal.aborted) throw signal.reason;
  let listener;
  try { return await Promise.race([promise, new Promise((_, reject) => {
    listener = () => reject(signal.reason); signal.addEventListener('abort', listener, { once: true });
  })]); } finally { signal.removeEventListener('abort', listener); }
}
export async function requestPublicUrl(url, { timeoutMs, signal, lookup = dnsLookup, request } = {}) {
  url = new URL(url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw unsafe('Unsupported URL');
  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) throw unsafe('Local destination');
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs);
  const addresses = await abortable(lookup(hostname, { all: true, verbatim: true }), bounded);
  if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) throw unsafe('Non-public destination');
  const address = addresses[0];
  const send = request || (url.protocol === 'https:' ? https.request : http.request);
  return new Promise((resolveResult, reject) => {
    const req = send(url, { method: 'GET', signal: bounded, agent: false, rejectUnauthorized: true,
      headers: { 'User-Agent': 'sap-tutorials-link-checker', Accept: '*/*' },
      lookup: (_host, options, callback) => options.all
        ? callback(null, [address]) : callback(null, address.address, address.family),
    }, response => {
      const result = { status: response.statusCode, location: response.headers.location };
      response.destroy(); resolveResult(result);
    });
    req.on('error', reject); req.end();
  });
}
async function checkUrl(value, config, signal, request) {
  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    try {
      let url = new URL(value);
      for (let hop = 0; ; hop++) {
        const response = await request(url, { timeoutMs: config.timeoutMs, signal });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          if (!response.location || hop >= config.maxRedirects) return { status: 'Redirect limit or missing Location' };
          url = new URL(response.location, url); continue;
        }
        if (config.acceptedStatuses.includes(response.status)) return {};
        if (response.status >= 500 && attempt < config.maxRetries) break;
        return { status: 'HTTP ' + response.status };
      }
    } catch (error) {
      if (signal.aborted || error.code === 'UNSAFE_URL') return { skipped: true, reason: signal.aborted ? 'incomplete' : 'blocked' };
      if (attempt === config.maxRetries) return { status: 'Network error (' + (error.code || error.name || 'request failed') + ')' };
    }
  }
}
const contained = (root, path) => {
  const part = relative(root, path);
  return part !== '..' && !part.startsWith('../') && !part.startsWith('..\\') && !isAbsolute(part);
};
export async function checkLinks(files, { root, config, request = requestPublicUrl } = {}) {
  root = realpathSync(root);
  const exclusions = config.exclude.map(pattern => new RegExp(pattern));
  const summary = { files: files.length, uniqueUrls: 0, checked: 0, skipped: 0, blocked: 0, incomplete: 0 }, failMap = {}, urls = new Map();
  let bytes = 0, filesChecked = 0;
  const failure = (file, link, status) => { (failMap[file] ||= []).push({ url: link.url, line: link.line, status }); };
  for (const file of [...new Set(files)]) {
    const path = resolve(root, file);
    if (!contained(root, path) || !/\.md$/i.test(path)) throw new Error('Invalid changed Markdown path');
    let source;
    try {
      if (!contained(root, realpathSync(path))) throw new Error('Markdown symlink escapes the workspace');
      const size = statSync(path).size;
      if (size > 1024 * 1024 || filesChecked >= config.maxFiles || bytes + size > config.maxTotalBytes) {
        summary.skipped++; summary.incomplete++; continue;
      }
      bytes += size; filesChecked++;
      source = readFileSync(path, 'utf8');
    } catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    for (const link of extractLinks(source, { onSkipped: () => { summary.skipped++; summary.incomplete++; } })) {
      if (!link.url || link.url.startsWith('#') || /[{}]/.test(link.url)) { summary.skipped++; continue; }
      if (!/^[a-z][a-z0-9+.-]*:/i.test(link.url)) {
        try {
          const destination = resolve(dirname(path), decodeURIComponent(link.url.split(/[?#]/)[0]));
          if (!contained(root, destination)) { summary.skipped++; summary.blocked++; continue; }
          if (!contained(root, realpathSync(destination))) { summary.skipped++; summary.blocked++; continue; }
          if (!statSync(destination).isFile()) failure(file, link, 'Local link is not a file');
        } catch (error) { failure(file, link, error.code === 'ENOENT' ? 'Local link target is missing' : 'Invalid local link'); }
        continue;
      }
      let url;
      try { url = new URL(link.url); } catch { failure(file, link, 'Invalid URL'); continue; }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) { summary.skipped++; continue; }
      url.hash = ''; const normalized = url.href;
      if (exclusions.some(pattern => pattern.test(normalized))) { summary.skipped++; continue; }
      if (!urls.has(normalized) && urls.size >= config.maxUrls) { summary.skipped++; summary.incomplete++; continue; }
      if (!urls.has(normalized)) urls.set(normalized, new Map());
      const entries = urls.get(normalized);
      if (!entries.has(file) || entries.get(file).line > link.line) entries.set(file, link);
    }
  }
  summary.uniqueUrls = urls.size;
  const work = [...urls].slice(0, config.maxUrls); summary.skipped += urls.size - work.length; summary.incomplete += urls.size - work.length;
  const signal = AbortSignal.timeout(config.maxDurationMs); let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(config.concurrency, work.length) }, async () => {
    while (cursor < work.length) {
      const [url, entries] = work[cursor++];
      if (signal.aborted) { summary.skipped++; summary.incomplete++; continue; }
      const result = await checkUrl(url, config, signal, request);
      if (result.skipped) { summary.skipped++; summary[result.reason]++; } else summary.checked++;
      if (result.status) for (const [file, link] of entries) failure(file, link, result.status);
    }
  }));
  return { fail_map: failMap, summary };
}
/** Replace an artifact atomically; never follow a PR-controlled output symlink. */
export function writeLinkReport(report, filename, root) {
  root = realpathSync(root); const output = resolve(root, filename);
  if (dirname(output) !== root) throw new Error('Link report must be a file in the workspace root');
  const temporary = resolve(root, '.link-report-' + randomUUID() + '.tmp');
  writeFileSync(temporary, JSON.stringify(report), { flag: 'wx' });
  try { renameSync(temporary, output); }
  catch (error) { unlinkSync(temporary); throw error; }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    writeLinkReport({ fail_map: {}, summary: { checked: 0, incomplete: 1 } }, process.env.LINK_REPORT_PATH || 'ly.json', process.cwd());
    const config = JSON.parse(readFileSync(new URL('../config/links.json', import.meta.url), 'utf8'));
    const list = readFileSync(process.env.CHANGED_FILES_PATH || 'changed-links.bin', 'utf8');
    const files = list.split('\0').filter(Boolean);
    const result = await checkLinks(files, { root: process.cwd(), config });
    writeLinkReport(result, process.env.LINK_REPORT_PATH || 'ly.json', process.cwd());
    console.log('Native link check: ' + JSON.stringify(result.summary));
  } catch (error) { console.error('Native link check failed: ' + error.message); process.exitCode = 1; }
}
