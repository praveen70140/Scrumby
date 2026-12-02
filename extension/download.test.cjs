const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const http = require('node:http');
const zlib = require('node:zlib');
const vm = require('node:vm');
const ts = require('./node_modules/typescript');
function load(root) {
  const cache = new Map();
  function source(filename) {
    if (cache.has(filename)) return cache.get(filename).exports;
    const module = { exports: {} }; cache.set(filename, module);
    const code = ts.transpileModule(fs.readFileSync(filename, 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
    vm.runInNewContext('(function(require,module,exports){' + code + '\n})', { Buffer, console, process, URL })(name => {
      if (name === 'vscode') return {};
      if (name === '../utils/Paths') return { Paths: { getBaseDir: () => root } };
      if (name.startsWith('.')) return source(path.resolve(path.dirname(filename), name + '.ts'));
      return require(name);
    }, module, module.exports);
    return module.exports;
  }
  return source(path.join(__dirname, 'src/player/Downloader.ts')).Downloader;
}
async function fixture(callback) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'scrumby-download-'));
  const lesson = { version: 2, meta: { id: 'lesson', title: 'Buttons', duration_ms: 60000 }, workspace: { files: {} }, media: { screen: { file: 'screen.mp4', duration_ms: 60000 } }, events: [] };
  let screenFailure = false, screenCalls = 0, disconnected = false;
  const server = http.createServer((req, res) => {
    if (req.url === '/lesson') res.end(zlib.gzipSync(JSON.stringify(lesson)));
    else if (req.url === '/screen') { screenCalls++; if (screenFailure) { res.writeHead(503); res.end('Unavailable'); } else res.end('screen fixture'); }
    else { res.writeHead(404); res.end('Optional camera absent'); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  let error;
  const api = { async getDownloadUrls() { if (error) throw new Error(error); return { revision: 'b'.repeat(64), scrim_url: base + '/lesson', screen_url: base + '/screen', video_url: base + '/camera' }; } };
  const Downloader = load(root);
  try { await callback({ root, api, downloader: new Downloader(api), setFailure(value) { screenFailure = value; }, setError(value) { error = value; }, get screenCalls() { return screenCalls; } }); }
  finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); fs.rmSync(root, { recursive: true, force: true }); }
}
test('downloads are atomic, optional camera failure is recorded, and verified assets are reused', async () => fixture(async s => {
  const folder = await s.downloader.downloadLessonAssets('lesson');
  const manifest = JSON.parse(fs.readFileSync(path.join(folder, 'cache-manifest.json')));
  assert.equal(manifest.warnings.length, 1);
  await s.downloader.downloadLessonAssets('lesson');
  assert.equal(s.screenCalls, 1);
  s.setError('Unable to reach the server.');
  assert.equal(await s.downloader.downloadLessonAssets('lesson'), folder);
  fs.writeFileSync(path.join(folder, 'screen.mp4'), 'corrupt');
  await assert.rejects(s.downloader.downloadLessonAssets('lesson'), /no verified offline copy/);
}));
test('required download failure leaves no ready cache and a retry recovers', async () => fixture(async s => {
  s.setFailure(true);
  await assert.rejects(s.downloader.downloadLessonAssets('lesson'), /Download failed/);
  const base = path.join(s.root, 'cache', 'lesson');
  assert.deepEqual(fs.readdirSync(base), []);
  s.setFailure(false);
  const folder = await s.downloader.downloadLessonAssets('lesson');
  assert.equal(fs.existsSync(path.join(folder, 'screen.mp4')), true);
}));
test('authorization failures cannot use the offline fallback', async () => fixture(async s => {
  await s.downloader.downloadLessonAssets('lesson');
  s.setError('Your session has expired. Sign in again to continue.');
  await assert.rejects(s.downloader.downloadLessonAssets('lesson'), /session has expired/);
}));
