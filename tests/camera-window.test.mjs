import test from 'node:test';
import assert from 'node:assert/strict';

// The module also auto-mounts in the page. Import with no matching elements, then mount explicitly.
globalThis.document = {getElementById: () => null};
const {setupCameraWindow, decodeCameraJpeg} = await import('../lib/camera-window.js');

test('an incompatible ImageBitmap decoder falls back once and frees image URLs', async t => {
  let bitmapAttempts = 0, revoked = [], nextUrl = 0;
  const savedBitmap = globalThis.createImageBitmap;
  globalThis.createImageBitmap = async () => { bitmapAttempts++; throw new Error('unsupported'); };
  t.mock.method(URL, 'createObjectURL', () => 'blob:camera-' + (++nextUrl));
  t.mock.method(URL, 'revokeObjectURL', url => revoked.push(url));
  const savedImage = globalThis.Image;
  globalThis.Image = class {
    width = 640; height = 360;
    set src(value) { queueMicrotask(() => this.onload()); }
  };
  try {
    const first = await decodeCameraJpeg(new Blob(['jpeg']));
    const second = await decodeCameraJpeg(new Blob(['jpeg']));
    assert.equal(first.width, 640);
    assert.equal(bitmapAttempts, 1, 'do not repeat an unsupported decoder on every frame');
    assert.deepEqual(revoked, []);
    first.close(); second.close();
    assert.deepEqual(revoked, ['blob:camera-1', 'blob:camera-2']);
    globalThis.Image = class { set src(value) { queueMicrotask(() => this.onerror()); } };
    await assert.rejects(decodeCameraJpeg(new Blob(['bad'])), /JPEG 图像无法解码/);
    assert.equal(revoked.at(-1), 'blob:camera-3');
  } finally {
    globalThis.Image = savedImage;
    globalThis.createImageBitmap = savedBitmap;
  }
});

function fixture() {
  const calls = {paint: [], clear: 0};
  function element() {
    const node = {hidden: false, textContent: '', className: '', style: {}, width: 0, height: 0,
      addEventListener() {}, setAttribute() {}};
    node.classList = {
      add(name) { node.className += ' ' + name; },
      remove(name) { node.className = node.className.replace(name, ''); },
      contains(name) { return node.className.split(' ').includes(name); },
    };
    node.getContext = () => ({
      setTransform() {}, clearRect() { calls.clear++; },
      createImageData(w, h) { return {data: new Uint8ClampedArray(w * h * 4)}; },
      putImageData() {}, drawImage(source) { calls.paint.push([source.width, source.height]); },
      strokeRect() {}, fillRect() {},
    });
    return node;
  }
  const nodes = new Map();
  globalThis.document = {getElementById(id) {
    if (!nodes.has(id)) nodes.set(id, element());
    return nodes.get(id);
  }, createElement: element};
  const listeners = new Map();
  globalThis.window = {addEventListener(name, handler) { listeners.set(name, handler); }};
  globalThis.localStorage = {getItem: () => null, setItem() {}};
  return {nodes, calls, listeners};
}

test('it uses the server capture defaults, supports legacy NV12, and clears a disconnected frame', async () => {
  const {nodes, calls} = fixture(), requests = [];
  let frames = 0;
  const raw = new Uint8Array(640 * 360 * 3 / 2).fill(128);
  const fetchImpl = async (url, options) => {
    requests.push({url, options});
    if (url === '/api/camera') return {json: async () => ({ok: true})};
    if (url === '/api/camera/status') return {json: async () => ({state: 'error', message: '源已断开'})};
    if (++frames === 1) return {status: 200,
      headers: new Map([['X-Frame-Width', '640'], ['X-Frame-Height', '360'], ['X-Frame-Seq', '10']]),
      arrayBuffer: async () => raw.buffer};
    return {status: 204};
  };
  const camera = setupCameraWindow({fetchImpl});
  await camera.start();
  // The polling loop is deliberately asynchronous to the open action.
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(JSON.parse(requests[0].options.body), {cmd: 'start', scale: 1});
  assert.deepEqual(calls.paint, [[640, 360]]);
  assert.equal(nodes.get('camera-canvas').width, 640);
  assert.equal(nodes.get('camera-canvas').height, 360);
  assert.equal(nodes.get('camera-status').textContent, '源已断开');
  assert.equal(nodes.get('camera-empty').hidden, false);
  assert.equal(calls.clear, 2, 'clear on opening and again when the source disconnects');
  camera.stop();
});

test('hardware JPEG is decoded once, retained for repaint, and released on close', async () => {
  const {calls, nodes} = fixture();
  let closeCount = 0, blobType;
  const bitmap = {width: 1920, height: 1080, close() { closeCount++; }};
  let requested = 0;
  const fetchImpl = async (url, options) => {
    if (options?.method === 'POST') return {json: async () => ({ok: true})};
    if (++requested > 1) return new Promise(() => {});
    return {status: 200, headers: new Map([['X-Frame-Format', 'jpeg'], ['X-Frame-Width', '1920'], ['X-Frame-Height', '1080']]),
      arrayBuffer: async () => new Uint8Array([255, 216, 255, 217]).buffer};
  };
  const camera = setupCameraWindow({fetchImpl, decodeImage: async blob => { blobType = blob.type; return bitmap; }});
  await camera.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(blobType, 'image/jpeg');
  assert.equal(closeCount, 0);
  assert.deepEqual(calls.paint, [[1920, 1080]]);
  assert.match(nodes.get('camera-status').textContent, /1920×1080 · JPEG/);
  nodes.get('camera-rotate').onclick();
  assert.deepEqual(calls.paint.at(-1), [1920, 1080]);
  assert.equal(nodes.get('camera-canvas').width, 1080);
  assert.equal(nodes.get('camera-canvas').height, 1920);
  assert.equal(closeCount, 0, 'rotation reuses the current live bitmap');
  camera.stop();
  assert.equal(closeCount, 1);
});

test('closing during JPEG decode releases the late bitmap and never repaints', async () => {
  const {calls} = fixture();
  let finishDecode, closeCount = 0, requested = 0;
  const decoding = new Promise(resolve => { finishDecode = resolve; });
  const fetchImpl = async (url, options) => {
    if (options?.method === 'POST') return {json: async () => ({ok: true})};
    requested++;
    return {status: 200, headers: new Map([['Content-Type', 'image/jpeg'], ['X-Frame-Width', '640'], ['X-Frame-Height', '360']]),
      arrayBuffer: async () => new ArrayBuffer(0)};
  };
  const camera = setupCameraWindow({fetchImpl, decodeImage: () => decoding});
  await camera.start();
  await new Promise(resolve => setImmediate(resolve));
  camera.stop();
  finishDecode({width: 640, height: 360, close() { closeCount++; }});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(closeCount, 1);
  assert.equal(calls.paint.length, 0);
  assert.equal(requested, 1);
});

test('a new JPEG replaces and releases only the previous displayed bitmap', async () => {
  fixture();
  let frames = 0, decoded = 0;
  const closed = [];
  const fetchImpl = async (url, options) => {
    if (options?.method === 'POST') return {json: async () => ({ok: true})};
    if (++frames > 2) return new Promise(() => {});
    return {status: 200, headers: new Map([['X-Frame-Format', 'jpeg'], ['X-Frame-Width', '640'], ['X-Frame-Height', '360']]),
      arrayBuffer: async () => new ArrayBuffer(0)};
  };
  const camera = setupCameraWindow({fetchImpl, decodeImage: async () => {
    const id = ++decoded;
    return {width: 640, height: 360, close() { closed.push(id); }};
  }});
  await camera.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(closed, [1]);
  camera.stop();
  assert.deepEqual(closed, [1, 2]);
});

test('a JPEG decode failure stops capture and exposes retry', async () => {
  const {nodes} = fixture(), commands = [];
  const fetchImpl = async (url, options) => {
    if (options?.method === 'POST') {
      commands.push(JSON.parse(options.body).cmd);
      return {json: async () => ({ok: true})};
    }
    return {status: 200, headers: new Map([['X-Frame-Format', 'jpeg']]), arrayBuffer: async () => new ArrayBuffer(0)};
  };
  const camera = setupCameraWindow({fetchImpl, decodeImage: async () => { throw new Error('invalid JPEG'); }});
  await camera.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commands, ['start', 'stop']);
  assert.match(nodes.get('camera-status').textContent, /画面解码失败：invalid JPEG/);
  assert.equal(nodes.get('camera-retry').hidden, false);
  camera.stop();
});


test('opening then closing before start completes leaves no reader running', async () => {
  const {nodes} = fixture(), requests = [];
  let finishStart;
  const started = new Promise(resolve => { finishStart = resolve; });
  const fetchImpl = async (url, options) => {
    const cmd = JSON.parse(options.body).cmd;
    requests.push({url, cmd, keepalive: options.keepalive});
    if (cmd === 'start') await started;
    return {json: async () => ({ok: true})};
  };
  const camera = setupCameraWindow({fetchImpl});
  assert.equal(requests.length, 0, 'mounting the page does not start a reader');
  const pending = camera.start();
  await new Promise(resolve => setImmediate(resolve));
  nodes.get('camera-close').onclick();
  finishStart();
  await pending;
  assert.equal(camera.isOpen(), false);
  assert.equal(nodes.get('camera-window').hidden, true);
  assert.deepEqual(requests.map(r => r.cmd), ['start', 'stop', 'stop'], 'late start is stopped again');
  assert.ok(requests.every(r => r.keepalive), 'closing the page may finish its stop request');
});

test('a quick reopen waits for the previous stop response before starting', async () => {
  fixture();
  const commands = [];
  let finishStop;
  const stopping = new Promise(resolve => { finishStop = resolve; });
  const fetchImpl = async (url, options) => {
    if (!options?.method) return new Promise(() => {});
    const cmd = JSON.parse(options.body).cmd;
    commands.push(cmd);
    if (cmd === 'stop') await stopping;
    return {json: async () => ({ok: true})};
  };
  const camera = setupCameraWindow({fetchImpl});
  await camera.start();
  camera.stop();
  const reopened = camera.start();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(commands, ['start', 'stop']);
  finishStop();
  await reopened;
  assert.deepEqual(commands, ['start', 'stop', 'start']);
  assert.equal(camera.isOpen(), true);
  camera.stop();
});

test('pagehide stops the reader and ignores an in-flight frame response', async () => {
  const {calls, listeners} = fixture(), requests = [];
  let finishFrame;
  const frame = new Promise(resolve => { finishFrame = resolve; });
  const fetchImpl = async (url, options) => {
    requests.push({url, options});
    if (options?.method === 'POST') return {json: async () => ({ok: true})};
    return frame;
  };
  const camera = setupCameraWindow({fetchImpl});
  await camera.start();
  listeners.get('pagehide')();
  finishFrame({status: 200, headers: new Map(), arrayBuffer: async () => new ArrayBuffer(0)});
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(camera.isOpen(), false);
  assert.equal(calls.paint.length, 0);
  assert.deepEqual(requests.filter(r => r.options?.body).map(r => JSON.parse(r.options.body).cmd), ['start', 'stop']);
  assert.equal(requests.filter(r => r.url.startsWith('/api/camera/frame')).length, 1, 'no next request after pagehide');
});
