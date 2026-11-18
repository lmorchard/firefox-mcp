#!/usr/bin/env node
/** End-to-end smoke of the page-content tools against a real Firefox.
 *
 *    node scripts/smoke-page-content.mjs --firefox-path <firefox binary> [--with-model-prefs]
 *    node scripts/smoke-page-content.mjs --marionette-port <port>
 *
 *  The second form attaches to a Firefox that is already running with
 *  -marionette and BiDi (--connect-existing), the way the pilo-evals-judge
 *  adapter runs this server.
 *
 *  Serves one local article, starts the built server (dist/index.js) headless
 *  with `--tools pages,page-content`, navigates to the article and calls
 *  extract_page_text, get_page_metadata, summarize_text and translate_text.
 *  --with-model-prefs sets the prefs summarization and translation need under
 *  remote control (the real Remote Settings server, translations and ML enabled).
 *  Prints one line per tool; exits 0 even when a tool reports an error, so a
 *  stock Firefox can be compared with a patched one.
 */

import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const ARTICLE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Zoo field notes</title></head>
<body><nav>Home | About | Contact</nav><article><h1>Zoo field notes</h1>
<p>The red pandas moved to the new enclosure on Tuesday. Keepers counted eleven bamboo feeders,
two water stations and one heated rock. The move took four hours and no animal was hurt.</p>
<p>Next week the team will repaint the reptile house. Visitors should use the north gate until Friday.</p>
<a href="/visit">Plan a visit</a></article><footer>Copyright Zoo Labs</footer></body></html>`;

const argv = process.argv.slice(2);
const at = argv.indexOf('--firefox-path');
const mp = argv.indexOf('--marionette-port');
if ((at < 0 || !argv[at + 1]) && (mp < 0 || !argv[mp + 1])) {
  console.error(
    'usage: smoke-page-content.mjs --firefox-path <firefox binary> [--with-model-prefs] | --marionette-port <port>'
  );
  process.exit(2);
}
const launch =
  mp >= 0
    ? ['--connect-existing', '--marionette-port', argv[mp + 1]]
    : ['--firefox-path', argv[at + 1], '--headless'];
const modelPrefs = argv.includes('--with-model-prefs')
  ? [
      '--pref',
      'services.settings.server=https://firefox.settings.services.mozilla.com/v1',
      '--pref',
      'browser.translations.enable=true',
      '--pref',
      'browser.ml.enable=true',
    ]
  : [];

const server = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(ARTICLE);
});
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const url = `http://127.0.0.1:${server.address().port}/article.html`;

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [
    join(ROOT, 'dist', 'index.js'),
    ...launch,
    '--tools',
    'pages,page-content',
    ...(mp >= 0 ? [] : ['--start-url', url]),
    ...modelPrefs,
  ],
  stderr: 'ignore',
});
const client = new Client({ name: 'smoke-page-content', version: '0.0.0' }, { capabilities: {} });
const short = (s) => (s.length > 160 ? `${s.slice(0, 157)}...` : s).replace(/\s+/gu, ' ');

try {
  await client.connect(transport);
  const tools = (await client.listTools()).tools.map((t) => t.name);
  console.log(`tools: ${tools.join(', ')}`);
  await client.callTool({ name: 'navigate_page', arguments: { url } });
  for (const [name, args] of [
    ['extract_page_text', { removeBoilerplate: true }],
    ['get_page_metadata', {}],
    [
      'summarize_text',
      {
        text: 'The red pandas moved to the new enclosure on Tuesday. Keepers counted eleven bamboo feeders, two water stations and one heated rock. The move took four hours and no animal was hurt.',
      },
    ],
    [
      'translate_text',
      { text: 'The red pandas moved on Tuesday.', sourceLanguage: 'en', targetLanguage: 'de' },
    ],
  ]) {
    const started = Date.now();
    const result = await client.callTool({ name, arguments: args });
    const text = result.content.map((c) => c.text ?? '').join(' ');
    console.log(
      `${result.isError ? 'ERROR' : 'ok   '} ${name} ${Date.now() - started} ms: ${short(text)}`
    );
  }
} finally {
  await client.close().catch(() => {});
  server.close();
}
