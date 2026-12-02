'use strict';

// lib/coreFour/mcp.ts: the core_four tool as a tiny MCP server (JSON-RPC over Streamable HTTP POST), and the
// facade's /cf/<id>/mcp route (lib/coreFour/index.ts handleMcp) for live sessions only.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mcp-test-'));
process.env.TERMHUB_DATA_DIR = path.join(tmp, 'data');
const mcp = require('../lib/coreFour/mcp.ts');
const cf = require('../lib/coreFour/index.ts');

const FOUR = { 'context.md': 'C', 'model.md': 'M', 'system-prompt.md': 'S', 'tools.md': 'T' };

(async () => {
  // ---- pure parts ----
  assert.strictEqual(mcp.outputDir(undefined, '/w', '/h'), path.resolve('/w', 'tmp/core-four'), 'default tmp/core-four under the session directory');
  assert.strictEqual(mcp.outputDir('cf4', '/w', '/h'), path.resolve('/w/cf4'));
  assert.strictEqual(mcp.outputDir('/abs/x', '/w', '/h'), path.resolve('/abs/x'));
  assert.strictEqual(mcp.outputDir('~/four', '/w', '/h'), path.join('/h', 'four'));
  assert.strictEqual(mcp.negotiate('2025-06-18'), '2025-06-18', 'a supported version is echoed');
  assert.strictEqual(mcp.negotiate('2025-03-26'), '2025-03-26');
  assert.strictEqual(mcp.negotiate('1999-01-01'), mcp.PROTOCOL_VERSIONS[0], 'else the newest');

  // ---- messages ----
  const ctx = { cwd: path.join(tmp, 'work'), dump: async () => FOUR };
  const H = (m) => mcp.handleMessage(m, ctx);
  const init = await H({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2' } } });
  assert.deepStrictEqual([init.id, init.result.protocolVersion, init.result.serverInfo.name, !!init.result.capabilities.tools], [1, '2025-06-18', 'jarvis', true]);
  assert.strictEqual(await H({ jsonrpc: '2.0', method: 'notifications/initialized' }), null, 'a notification has no answer');
  assert.deepStrictEqual((await H({ jsonrpc: '2.0', id: 2, method: 'ping' })).result, {});
  const list = await H({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.deepStrictEqual(list.result.tools.map((t) => t.name), ['core_four']);
  assert.deepStrictEqual(Object.keys(list.result.tools[0].inputSchema.properties), ['output_dir']);
  const call = await H({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'core_four', arguments: { output_dir: 'out/four' } } });
  assert.strictEqual(call.result.isError, false);
  const paths = call.result.content[0].text.split('\n');
  assert.deepStrictEqual(paths, mcp.FILES.map((f) => path.join(tmp, 'work', 'out', 'four', f)), 'the four absolute paths, relative to the session directory');
  assert.strictEqual(fs.readFileSync(paths[3], 'utf8'), 'T');
  fs.writeFileSync(paths[0], 'old');
  await H({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'core_four', arguments: { output_dir: 'out/four' } } });
  assert.strictEqual(fs.readFileSync(paths[0], 'utf8'), 'C', 'overwritten');
  await H({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'core_four', arguments: {} } });
  assert.ok(fs.existsSync(path.join(tmp, 'work', 'tmp', 'core-four', 'model.md')), 'the default folder');
  assert.strictEqual((await H({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'nope' } })).error.code, -32602);
  assert.strictEqual((await H({ jsonrpc: '2.0', id: 8, method: 'resources/list' })).error.code, -32601, 'an unknown method');
  assert.strictEqual((await H({ id: 9, method: 'ping' })).error.code, -32600, 'not JSON-RPC 2.0');
  const bad = await mcp.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'core_four', arguments: {} } }, { cwd: '/w', dump: async () => { throw new Error('no transcript'); } });
  assert.deepStrictEqual([bad.result.isError, bad.result.content[0].text], [true, 'core_four failed: no transcript'], 'a failing tool is a result the agent reads');

  // ---- over HTTP, through the facade: live sessions only ----
  const sessions = new Map([['s1', { id: 's1', kind: 'opencode', cwd: path.join(tmp, 'live') }], ['sh', { id: 'sh', kind: 'cursor', cwd: tmp }]]);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (!cf.handleMcp(req, res, u.pathname, (id) => sessions.get(id) || null)) { res.writeHead(418); res.end(); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const post = (p, body, headers = {}) => fetch(`${base}${p}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers }, body: typeof body === 'string' ? body : JSON.stringify(body) });
  let r = await post('/cf/s1/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } });
  assert.strictEqual(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  assert.strictEqual((await r.json()).result.protocolVersion, '2025-03-26');
  r = await post('/cf/s1/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.deepStrictEqual([r.status, await r.text()], [202, ''], 'a notification: 202, no body');
  r = await post('/cf/s1/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepStrictEqual((await r.json()).result.tools.map((t) => t.name), ['core_four']);
  assert.strictEqual((await post('/cf/s1/mcp', '{nope')).status, 400, 'a parse error');
  assert.strictEqual((await post('/cf/s1/mcp', { jsonrpc: '2.0', id: 3, method: 'ping' }, { origin: 'http://evil.example' })).status, 403, 'a browser (Origin) is refused');
  assert.strictEqual((await post('/cf/s1/mcp', 'x', { 'content-type': 'text/plain' })).status, 415);
  assert.strictEqual((await fetch(`${base}/cf/s1/mcp`)).status, 405, 'no stream to GET');
  assert.strictEqual((await post('/cf/gone/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404, 'a closed session has no server');
  assert.strictEqual((await post('/cf/sh/mcp', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404, 'nor a session with no harness');
  assert.strictEqual((await post('/cf/s1/anthropic/v1/messages', {})).status, 418, 'other /cf/ paths are not the MCP server\'s');
  srv.close();

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('coreFourMcp ok');
})().catch((e) => { console.error(e); process.exit(1); });
