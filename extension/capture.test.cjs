const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const ts = require('./node_modules/typescript');

function loadTs(file, overrides = {}) {
  const js = ts.transpileModule(fs.readFileSync(path.join(__dirname, 'src', file), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const module = { exports: {} };
  vm.runInNewContext('(function(require,module,exports){' + js + '\n})', { Buffer, console, setTimeout, clearTimeout })(
    name => overrides[name] ?? require(name), module, module.exports);
  return module.exports;
}
const { capturePage } = loadTs('recorder/CapturePage.ts');

class Events {
  listeners = new Map();
  addEventListener(name, fn) { const list = this.listeners.get(name) ?? []; list.push(fn); this.listeners.set(name, list); }
  async emit(name, event = {}) { for (const fn of this.listeners.get(name) ?? []) await fn(event); }
}
class Track {
  constructor(kind) { this.kind = kind; this.readyState = 'live'; }
  stop() { this.readyState = 'ended'; }
}
class Stream {
  constructor(tracks = []) { this.tracks = tracks; }
  getTracks() { return this.tracks; }
  getVideoTracks() { return this.tracks.filter(t => t.kind === 'video'); }
  getAudioTracks() { return this.tracks.filter(t => t.kind === 'audio'); }
}
function browser() {
  const elements = new Map();
  for (const id of ['videoToggle', 'audioToggle', 'cameraPreview', 'cameraPlaceholder', 'amplitude', 'audioLabel', 'startBtn', 'stopBtn', 'status', 'meter']) {
    elements.set(id, Object.assign(new Events(), { checked: false, disabled: false, style: {}, dataset: {}, readyState: 2,
      videoWidth: 640, videoHeight: 480, setAttribute(name, value) { this[name] = value; }, async play() {} }));
  }
  const drawing = { fillRect() { this.last = 'blank'; }, fillText() {}, drawImage() { this.last = 'camera'; } };
  const sources = [], recorders = [], requests = [], intervals = [], controls = [];
  let deny = false, delay;
  class AudioNode {
    connections = [];
    connect(target) { this.connections.push(target); return target; }
    disconnect() { this.connections = []; }
  }
  class AudioContext {
    createMediaStreamDestination() { return { stream: new Stream([new Track('audio')]) }; }
    createAnalyser() { return { fftSize: 1024, getFloatTimeDomainData(samples) { samples.fill(.1); } }; }
    createOscillator() { return Object.assign(new AudioNode(), { start() {}, stop() {} }); }
    createGain() { return Object.assign(new AudioNode(), { gain: {} }); }
    createMediaStreamSource(stream) { const source = new AudioNode(); source.stream = stream; sources.push(source); return source; }
    async resume() {} async close() {}
  }
  class MediaRecorder extends Events {
    static isTypeSupported() { return true; }
    constructor(stream) { super(); this.stream = stream; this.state = 'inactive'; recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; void this.emit('dataavailable', { data: { size: 1 } }).then(() => this.emit('stop')); }
  }
  class EventSource extends Events {
    constructor() { super(); controls.push(this); }
    close() { this.closed = true; }
  }
  const window = new Events();
  vm.runInNewContext(capturePage().match(/<script>([\s\S]*?)<\/script>/)[1], {
    document: { getElementById: id => elements.get(id), querySelector: () => elements.get('meter'),
      createElement: () => ({ getContext: () => drawing, captureStream: () => new Stream([new Track('video')]) }) },
    navigator: { mediaDevices: {
      async getUserMedia(options) {
        if (deny) throw new Error('Permission denied');
        const stream = new Stream([...(options.video ? [new Track('video')] : []), ...(options.audio ? [new Track('audio')] : [])]);
        if (delay) await delay;
        return stream;
      }, async getDisplayMedia() { return new Stream([new Track('video')]); },
    } },
    window, AudioContext, MediaRecorder, MediaStream: Stream, EventSource, performance: { now: () => 1000 },
    setTimeout(fn) { fn(); return 1; },
    setInterval(fn) { intervals.push(fn); return intervals.length; }, clearInterval() {},
    requestAnimationFrame(fn) { window.frame = fn; return 1; }, cancelAnimationFrame() {},
    async fetch(url, options) { requests.push({ url, ...options }); return { ok: true }; }, console,
  });
  return { elements, drawing, sources, recorders, requests, intervals, controls, window,
    deny() { deny = true; }, delay(promise) { delay = promise; },
    async toggle(id, enabled) { const el = elements.get(id); el.checked = enabled; await el.emit('change'); },
    async settle() { for (let i = 0; i < 30; i++) await Promise.resolve(); },
  };
}

test('camera enables microphone; preview meter reacts; disabling audio releases both devices', async () => {
  const b = browser(); await b.toggle('videoToggle', true);
  assert.equal(b.elements.get('audioToggle').checked, true);
  assert.equal(b.elements.get('cameraPlaceholder').hidden, true);
  b.window.frame(); assert.equal(b.elements.get('meter')['aria-valuenow'], '30');
  const camera = b.elements.get('cameraPreview').srcObject, mic = b.sources[0].stream;
  await b.toggle('audioToggle', false);
  assert.equal(camera.getTracks()[0].readyState, 'ended');
  assert.equal(mic.getTracks()[0].readyState, 'ended');
  assert.equal(b.sources[0].connections.length, 0);
  assert.equal(b.elements.get('videoToggle').checked, false);
  assert.equal(b.elements.get('meter')['aria-valuenow'], '0');
});
test('permission denial restores controls and still permits screen recording', async () => {
  const b = browser(); b.deny(); await b.toggle('videoToggle', true);
  assert.equal(b.elements.get('videoToggle').checked, false);
  assert.equal(b.elements.get('audioToggle').checked, false);
  assert.match(b.elements.get('status').textContent, /Permission denied/);
  await b.elements.get('startBtn').emit('click'); assert.equal(b.recorders.length, 3);
});
test('live toggles keep continuous streams and flush all final chunks before completion', async () => {
  const b = browser(); await b.elements.get('startBtn').emit('click');
  const streams = b.recorders.map(r => r.stream);
  await b.toggle('videoToggle', true); b.intervals[0](); assert.equal(b.drawing.last, 'camera');
  await b.toggle('videoToggle', false); b.intervals[0](); assert.equal(b.drawing.last, 'blank');
  assert.equal(b.elements.get('audioToggle').checked, true);
  await b.toggle('audioToggle', false); assert.equal(b.sources[0].connections.length, 0);
  assert.deepEqual(b.recorders.map(r => r.stream), streams);
  await b.elements.get('stopBtn').emit('click'); await b.settle();
  assert.deepEqual(b.requests.map(r => r.url), ['/started', '/chunk/screen', '/chunk/webcam', '/chunk/audio', '/finished']);
  const result = JSON.parse(b.requests.at(-1).body); assert.equal(result.video, true); assert.equal(result.audio, true);
});
test('VS Code stop flushes capture and feeds that stayed off remain absent', async () => {
  const b = browser(); await b.elements.get('startBtn').emit('click');
  await b.controls[0].emit('stop'); await b.settle();
  const result = JSON.parse(b.requests.at(-1).body); assert.equal(result.video, false); assert.equal(result.audio, false);
  assert.equal(b.controls[0].closed, true);
});
test('pending camera permission cannot reactivate devices after stopping', async () => {
  const b = browser(); await b.elements.get('startBtn').emit('click');
  let release; b.delay(new Promise(resolve => { release = resolve; }));
  const enabling = b.toggle('videoToggle', true); await b.settle();
  await b.controls[0].emit('stop'); await b.settle(); release(); await enabling;
  assert.equal(b.elements.get('cameraPreview').srcObject, null);
  assert.equal(b.elements.get('videoToggle').checked, false); assert.equal(b.elements.get('audioToggle').checked, false);
});
test('server finalizes uploaded streams into valid lesson media and removes stale assets', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scrumby-capture-'));
  let capture;
  try {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=10:d=0.5', '-c:v', 'libvpx', path.join(dir, 'fixture.webm')]);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=0.5', '-c:a', 'libopus', path.join(dir, 'mic.webm')]);
    let opened; const openedPromise = new Promise(resolve => { opened = resolve; });
    const { ScreenCapture } = loadTs('recorder/ScreenCapture.ts', {
      vscode: { env: { openExternal(url) { opened(url); return Promise.resolve(true); } }, Uri: { parse: v => v }, commands: { executeCommand() {} } },
      './CapturePage': { capturePage },
    });
    capture = new ScreenCapture();
    fs.writeFileSync(path.join(dir, 'audio.ogg'), 'stale'); fs.writeFileSync(path.join(dir, 'webcam.mp4'), 'stale');
    const started = capture.start(dir), url = await openedPromise;
    assert.equal(fs.existsSync(path.join(dir, 'audio.ogg')), false);
    async function post(route, body) { const res = await fetch(url + route, { method: 'POST', body }); assert.equal(res.status, 200); }
    await post('started'); await started;
    const video = fs.readFileSync(path.join(dir, 'fixture.webm'));
    await post('chunk/screen', video); await post('chunk/webcam', video);
    await post('chunk/audio', fs.readFileSync(path.join(dir, 'mic.webm')));
    await post('finished', JSON.stringify({ video: true, audio: true, durationMs: 500 })); await capture.stop();
    assert.equal(capture.durationMs, 500);
    for (const file of ['screen.webm', 'webcam.mp4', 'audio.ogg']) {
      assert.ok(fs.statSync(path.join(dir, file)).size > 100);
      const probe = JSON.parse(execFileSync('ffprobe', ['-v', 'quiet', '-show_streams', '-of', 'json', path.join(dir, file)], { encoding: 'utf8' }));
      assert.equal(probe.streams[0].codec_type, file === 'audio.ogg' ? 'audio' : 'video');
    }
  } finally {
    if (capture) await capture.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
