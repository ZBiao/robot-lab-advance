/**
 * Controller integration only: actual app.js with real motion/heading engines.
 * Tiny isolated DOM, media and SSE doubles; no browser, WebGL or visual assertions.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFile} from 'node:fs/promises';
import {MotionEngine, AXES, neutralPose} from '../lib/motion.js';
import {HeadingController} from '../lib/heading.js';

const [appSource, htmlSource, catalogJSON, protocolJSON] = await Promise.all([
  readFile(new URL('../app.js', import.meta.url), 'utf8'),
  readFile(new URL('../index.html', import.meta.url), 'utf8'),
  readFile(new URL('../data/catalog.json', import.meta.url), 'utf8'),
  readFile(new URL('../data/ServoActionList.json', import.meta.url), 'utf8'),
]);
const appWithoutImports = appSource.replace(/^import[^\n]*\n/gm, '');

class Events {
  constructor() { this.listeners = new Map(); }
  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }
  emit(type, event = {}) {
    this['on' + type]?.(event);
    for (const listener of this.listeners.get(type) || []) listener(event);
  }
}

function makeDOM() {
  const nodes = new Map(), dataNodes = [];
  class Element extends Events {
    constructor(tagName = 'div') {
      super(); this.tagName = tagName.toUpperCase(); this.children = []; this.parent = null;
      this.dataset = {}; this.attributes = {}; this.style = {}; this.className = ''; this.hidden = false;
      this.disabled = false; this._text = ''; this._value = ''; this._id = '';
      this.classList = {
        contains: name => this.className.split(/\s+/).includes(name),
        add: name => { this.className = [...new Set([...this.className.split(/\s+/).filter(Boolean), name])].join(' '); },
        remove: name => { this.className = this.className.split(/\s+/).filter(x => x !== name).join(' '); },
        toggle: (name, force) => {
          const present = force ?? !this.classList.contains(name);
          this.classList[present ? 'add' : 'remove'](name); return present;
        },
      };
    }
    set id(value) { this._id = value; nodes.set(value, this); }
    get id() { return this._id; }
    set value(value) { this._value = String(value); }
    get value() { return this._value; }
    set textContent(value) { this._text = String(value); this.children = []; }
    get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
    get lastChild() { return this.children.at(-1); }
    get lastElementChild() { return this.children.at(-1); }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getBoundingClientRect() { return {right:1100,bottom:310}; }
    contains(node) { return this===node||this.children.some(child=>child.contains(node)); }
    append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
    prepend(...children) { for (const child of children) child.parent = this; this.children.unshift(...children); }
    replaceChildren(...children) { this.children = []; this._text = ''; this.append(...children); }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(child => child !== this); }
    querySelector(selector) {
      for (const child of this.children) {
        if (selector.startsWith('.') && child.classList.contains(selector.slice(1))) return child;
        const found = child.querySelector(selector); if (found) return found;
      }
      return null;
    }
    click() { if (!this.disabled) return this.onclick?.({target: this}); }
  }
  class Video extends Element {
    constructor() { super('video'); this.paused = true; this.currentTime = 0; this.playbackRate = 1; this.loop = false; this.playCalls = 0; }
    load() { this.paused = true; this.currentTime = 0; }
    play() { this.paused = false; this.playCalls++; return Promise.resolve(); }
    pause() { this.paused = true; }
  }
  for (const match of htmlSource.matchAll(/<([a-z][\w-]*)\b([^>]*)>/g)) {
    const [, tag, attributes] = match;
    const id = attributes.match(/\bid="([^"]+)"/)?.[1];
    const data = [...attributes.matchAll(/\bdata-(\w+)="([^"]+)"/g)];
    if (!id && !data.length) continue;
    const node = tag === 'video' ? new Video() : new Element(tag);
    if (id) node.id = id;
    node.className = attributes.match(/\bclass="([^"]*)"/)?.[1] || '';
    node.value = attributes.match(/\bvalue="([^"]*)"/)?.[1] || '';
    node.hidden = /\bhidden\b/.test(attributes); node.disabled = /\bdisabled\b/.test(attributes);
    for (const [, key, value] of data) node.dataset[key] = value;
    if (data.length) dataNodes.push(node);
  }
  // Select defaults and the text-node child relied upon by connection updates.
  nodes.get('speed').value = '1'; nodes.get('event-example').value = 'action';
  nodes.get('connection').append(new Element('i'), new Element('#text'));
  const empty = new Element('p'); empty.className = 'empty'; nodes.get('event-list').append(empty);
  const document = new Events();
  Object.assign(document, {
    hidden: false, activeElement: null,
    getElementById: id => nodes.get(id) || null,
    createElement: tag => new Element(tag),
    createTextNode: text => { const node = new Element('#text'); node.textContent = text; return node; },
    querySelectorAll: selector => {
      const key = selector.match(/^\[data-(\w+)\]$/)?.[1];
      return key ? dataNodes.filter(node => key in node.dataset) : [];
    },
  });
  return {document, nodes};
}

async function launch({networkHandler=null,slotHandler=null,fallbackHandler=null,headingHandler=null,failFetch=false,controlHandler=null,logHandler=null,storage=null}={}) {
  const {document, nodes} = makeDOM();
  const streams = [], posts = [], controls = [], window = new Events();
  let clock = 0, raf = null, reloadCount = 0;
  window.location = {reload: () => { reloadCount++; }};
  if(storage)window.localStorage=storage;
  class EventSource extends Events {
    constructor(url) { super(); this.url = url; this.closed = false; streams.push(this); }
    close() { this.closed = true; }
  }
  class RobotView {
    constructor(container) { assert.equal(container.id, 'viewport'); this.renderCount = 0; }
    async load() { this.loaded = true; }
    setFace(video) { this.video = video; }
    setPose(pose) { this.pose = {...pose}; }
    setBaseHeading(angle) { this.heading = angle; }
    resetCamera(view) { this.cameraView = view; }
    render() { this.renderCount++; }
  }
  const context = vm.createContext({
    document, window, EventSource, RobotView, MotionEngine, HeadingController, AXES,
    console, Blob, URL, AbortController, TextDecoder, setTimeout, performance: {now: () => clock},
    requestAnimationFrame: callback => { raf = callback; return 1; },
    fetch: async (url, options) => {
      if (failFetch) throw new TypeError('Failed to fetch');
      if (url === '/api/adb/network') return {ok:true,json:async()=>networkHandler(JSON.parse(options.body))};
      if (url === '/api/board/slot') return {ok:true,json:async()=>slotHandler?.()??{}};
      if (url === '/api/board/fallback') return {ok:true,json:async()=>fallbackHandler?.()??{}};
      if (url === '/api/board/heading') return {ok:true,json:async()=>headingHandler?.()??{}};
      if (url === '/data/catalog.json') return {ok: true, json: async () => JSON.parse(catalogJSON)};
      if (url === '/data/ServoActionList.json') return {ok: true, json: async () => JSON.parse(protocolJSON)};
      if (url === '/api/board/log-stream' && logHandler) return logHandler(JSON.parse(options.body),options.signal);
      if (url === '/api/events' && options?.method === 'POST') {
        const event = {...JSON.parse(options.body), seq: posts.length + 1}; posts.push(event);
        return {ok: true, json: async () => ({ok: true, event})};
      }
      if (url === '/api/board/control' && options?.method === 'POST') {
        const payload=JSON.parse(options.body);controls.push(payload);
        const data=await controlHandler(payload);
        return {ok:data.ok,status:data.ok?200:502,json:async()=>data};
      }
      throw new Error(`Unexpected fetch ${url}`);
    },
  });
  vm.runInContext(appWithoutImports + '\n;globalThis.__controller = {get engine(){return engine},get heading(){return heading},get view(){return view},get faceOwner(){return faceOwner},get events(){return eventLog}};', context, {filename: 'app.js'});
  await new Promise(resolve => setImmediate(resolve));
  const get = id => { const node = nodes.get(id); assert.ok(node, `DOM id ${id}`); return node; };
  if (!failFetch) {
    assert.equal(get('error').hidden, true, get('error').textContent);
    assert.ok(raf, 'boot scheduled an animation frame');
  }
  const api = {
    ...context.__controller, controller: context.__controller, document, get, posts, controls, window,
    video: get('face-video'), stream: streams[0],
    get reloadCount() { return reloadCount; },
    frame(seconds) {
      clock += seconds * 1000;
      const video = get('face-video'); if (!video.paused) video.currentTime += seconds * video.playbackRate;
      const callback = raf; raf = null; callback(clock); assert.ok(raf, 'animation continues');
    },
    hidden(value) { document.hidden = value; document.emit('visibilitychange'); },
    signal(event) { streams[0].emit('message', {data: JSON.stringify({source: 'injected', ...event})}); },
  };
  return api;
}

function finishMotion(app) {
  for (let i = 0; i < 120 && app.engine.status === 'running'; i++) app.frame(0.5);
  assert.notEqual(app.engine.status, 'running', 'action finished');
}
const face = app => app.get('face-name').textContent.slice(0, 3);
const queueLogs = app => app.events.filter(e => e.type === 'sequence').map(e => e.description);

test('actual controller boots with catalog, seven controls, default face, stages, and bridge', async () => {
  const app = await launch(); app.stream.emit('open'); app.frame(0.1);
  assert.equal(app.get('startup-recovery').hidden, true);
  assert.equal(app.get('loading').hidden, true);
  assert.equal(app.get('selection-id').textContent, 'A02');
  assert.equal(app.get('library-list').children.length, 21);
  assert.equal(app.get('joint-controls').children.length, 7);
  assert.equal(app.get('stage-track').children.length, 3);
  assert.match(app.get('face-name').textContent, /^D01/);
  assert.equal(app.video.paused, false); assert.equal(app.video.loop, true);
  assert.equal(app.stream.url, '/api/events');
  assert.match(app.get('connection').textContent, /^在线$/);
  assert.equal(app.engine.status, 'idle'); assert.ok(app.view.renderCount > 0);
});

test('action controls use real motion and DOA continues independently during seven-axis pause', async () => {
  const app = await launch();
  app.get('play').click(); app.signal({type: 'doa', frame: 'world', angle_deg: 120});
  app.frame(0.25);
  assert.equal(app.engine.action.action_id, 1); assert.equal(app.engine.stageIndex, 1);
  assert.equal(app.engine.pose.arm_l_forward, 30); assert.equal(app.heading.current, 165);
  assert.match(app.get('face-name').textContent, /^F02/);
  app.get('pause').click();
  const pose = {...app.engine.pose}; app.frame(0.25);
  assert.deepEqual(app.engine.pose, pose); assert.equal(app.heading.current, 150);
  assert.equal(app.video.paused, true);
  app.get('pause').click(); assert.equal(app.video.paused, false);
  app.frame(20);
  assert.equal(app.engine.status, 'completed'); assert.deepEqual(app.engine.pose, neutralPose());
  assert.equal(app.heading.current, 120); assert.match(app.get('face-name').textContent, /^D01/);
});

test('state override retains screen ownership after the current action completes', async () => {
  const app = await launch(); app.get('play').click(); app.frame(0.1);
  app.signal({type: 'state', state_id: 'T03'}); const source = app.video.src;
  assert.equal(app.controller.faceOwner, 'signal'); app.frame(20);
  assert.equal(app.engine.status, 'completed'); assert.equal(app.video.src, source);
  assert.match(app.get('face-name').textContent, /^T03/); assert.equal(app.video.loop, true);
});

test('hidden page freezes media and motion and resumes without a long-frame jump', async () => {
  const app = await launch(); app.get('play').click(); app.frame(0.2);
  const pose = {...app.engine.pose}, mediaTime = app.video.currentTime;
  app.hidden(true); assert.equal(app.video.paused, true); app.frame(12);
  assert.deepEqual(app.engine.pose, pose); assert.equal(app.video.currentTime, mediaTime);
  app.hidden(false); assert.equal(app.video.paused, false); app.frame(0.1);
  assert.equal(app.engine.pose.arm_l_forward, pose.arm_l_forward + 12);
  assert.ok(Math.abs(app.video.currentTime - mediaTime - 0.1) < 1e-8);
  app.get('pause').click(); app.hidden(true); app.frame(8); app.hidden(false);
  assert.equal(app.video.paused, true); assert.equal(app.engine.paused, true);
});

test('new hidden events defer media playback, and a hidden stop prevents resumption', async () => {
  const app = await launch(); app.hidden(true);
  app.signal({type: 'action', action_id: 'A19'}); app.frame(4);
  assert.equal(app.engine.action.action_id, 18); assert.equal(app.engine.elapsed, 0);
  assert.match(app.get('face-name').textContent, /^F19/); assert.equal(app.video.paused, true);
  app.signal({type: 'state', state_id: 'R02'}); assert.equal(app.video.paused, true);
  assert.match(app.get('face-name').textContent, /^F19/, 'the state waits for the running action');
  app.hidden(false); assert.equal(app.video.paused, false);
  app.video.onended(); finishMotion(app); assert.match(app.get('face-name').textContent, /^R02/);
  app.hidden(true); app.signal({type: 'stop'}); app.frame(4); app.hidden(false);
  assert.equal(app.video.paused, true); assert.equal(app.engine.status, 'stopped');
});

test('stop holds current pose and heading; reset returns both and restores idle face', async () => {
  const app = await launch(); app.get('play').click(); app.signal({type: 'doa', frame: 'world', angle_deg: 120}); app.frame(0.3);
  const pose = {...app.engine.pose}, heading = app.heading.current;
  app.get('stop').click(); app.frame(10);
  assert.deepEqual(app.engine.pose, pose); assert.equal(app.heading.current, heading); assert.equal(app.video.paused, true);
  app.get('reset-all').click(); app.frame(10);
  assert.deepEqual(app.engine.pose, neutralPose()); assert.equal(app.heading.current, 180);
  assert.match(app.get('face-name').textContent, /^D01/); assert.equal(app.video.paused, false);
});

test('SSE disconnect and gap stop playback; reopen waits for a new command', async () => {
  const app = await launch(); app.stream.emit('open'); app.get('play').click(); app.frame(0.2);
  app.stream.emit('error');
  assert.equal(app.engine.status, 'stopped'); assert.equal(app.video.paused, true);
  assert.match(app.get('error').textContent, /已断开/); const pose = {...app.engine.pose};
  assert.equal(app.get('startup-recovery').hidden, true, 'ordinary connection errors do not expose startup reload help');
  app.stream.emit('open'); app.frame(5);
  assert.deepEqual(app.engine.pose, pose); assert.equal(app.engine.status, 'stopped');
  app.signal({type: 'action', action_id: 'A03'}); app.frame(0.1); assert.equal(app.engine.status, 'running');
  app.stream.emit('gap'); assert.equal(app.engine.status, 'stopped'); assert.equal(app.video.paused, true);
  assert.match(app.get('error').textContent, /不连续/);
  app.window.emit('pagehide'); assert.equal(app.stream.closed, true);
});

test('failed startup explains unavailable resources and offers an explicit reload', async () => {
  const app = await launch({failFetch:true});
  assert.equal(app.get('error').hidden, false);
  assert.match(app.get('error').textContent, /本地服务不可用或预览资源未能加载/);
  assert.equal(app.get('startup-recovery').hidden, false);
  assert.equal(app.get('loading').hidden, true);
  assert.equal(app.get('play').disabled, true);
  assert.equal(app.reloadCount, 0);
  app.get('reload-preview').click();
  assert.equal(app.reloadCount, 1);
  assert.equal(app.stream, undefined, 'failed startup does not claim an event connection');
});

test('UI event submission forces injected provenance instead of accepting a board claim', async () => {
  const app = await launch();
  app.get('event-json').value = JSON.stringify({type: 'action', source: 'board', action_id: 'A02'});
  await app.get('send-event').click();
  assert.equal(app.posts.length, 1); assert.equal(app.posts[0].source, 'injected');
  assert.match(app.get('event-result').textContent, /已提交事件 #1/);
  assert.equal(app.engine.status, 'idle', 'POST acceptance alone does not execute; SSE reception does');
});

test('a captured board emotion plays immediately and restores the default face and label when it ends', async () => {
  const app = await launch();
  app.signal({type: 'expression', source: 'board', expression_id: 'F02', mode: 'once', emotion: 'joy'});
  assert.match(app.get('face-name').textContent, /^F02/); assert.equal(app.video.loop, false);
  app.video.onended();
  assert.match(app.get('face-name').textContent, /^D01/); assert.equal(app.video.loop, true);
  assert.equal(app.get('live-emotion').textContent,'默认');
  assert.equal(app.engine.status, 'idle', 'no action_id, no motion');
});

test('a new board emotion replaces the face immediately while paired body motions remain queued', async () => {
  const app = await launch();
  app.signal({type: 'expression', source: 'board', expression_id: 'F02', mode: 'once', action_id: 'A02', emotion: 'joy'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'joy',task_id:'1'});
  app.signal({type: 'expression', source: 'board', expression_id: 'F05', mode: 'once', action_id: 'A05', emotion: 'sad'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'sad',task_id:'2'});
  app.frame(0.1);
  assert.equal(face(app), 'F05'); assert.equal(app.engine.action.action_id, 1); assert.equal(app.engine.status, 'running');
  assert.equal(app.get('live-emotion').textContent,'难过 · sad');
  assert.match(app.get('live-queue').textContent, /动作预览中 喜悦 · joy.*排队 1/);
  app.video.onended(); assert.equal(face(app), 'D01', 'the face returns to default while body motion continues');
  assert.equal(app.get('live-emotion').textContent,'默认');
  finishMotion(app);
  assert.equal(face(app), 'D01','the old body queue cannot restore an old face');
  assert.ok(app.engine.status==='completed'||app.engine.action.action_id===4);
});

test('signalled actions play in sequence: the next waits for both the motion and the face', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'}); app.frame(0.1);
  app.signal({type: 'action', action_id: 'A03'});
  assert.equal(app.engine.action.action_id, 1, 'A03 did not cut A02 short'); assert.equal(face(app), 'F02');
  assert.match(app.get('live-queue').textContent, /播放中 A02.*排队 1/);
  finishMotion(app);
  assert.equal(app.engine.status, 'completed'); assert.equal(face(app), 'F02', 'still waiting for the face');
  app.video.onended(); app.frame(0.1);
  assert.equal(app.engine.action.action_id, 2); assert.equal(app.engine.status, 'running'); assert.equal(face(app), 'F03');
  app.video.onended(); finishMotion(app);
  assert.equal(face(app), 'D01', 'an action hands the screen back to idle'); assert.equal(app.get('live-queue').textContent, '队列空');
});

test('a face that finishes first waits for its motion before the next starts', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'}); app.video.onended();
  app.signal({type: 'expression', source: 'injected', expression_id: 'F05', mode: 'once', emotion: 'surprise'});
  assert.equal(face(app), 'F02', 'the action face moved on to its own loop, not to F05');
  finishMotion(app); assert.equal(face(app), 'F05'); assert.equal(app.video.loop, false);
  app.video.onended(); assert.equal(face(app), 'D01');
});

test('repeats of what is playing or queued merge, and a full queue drops the oldest', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'});
  app.signal({type: 'action', action_id: 'A02'});
  assert.match(queueLogs(app).at(-1), /A02 .*与正在播放的相同，合并/);
  const ids = ['F03', 'F04', 'F05', 'F06', 'F07', 'F08', 'F09'];
  for (const id of ids) app.signal({type: 'expression', source: 'board', expression_id: id, mode: 'once'});
  app.signal({type: 'expression', source: 'board', expression_id: 'F09', mode: 'once'});
  assert.match(queueLogs(app).at(-3), /已满，丢弃最早排队的 F03/);
  assert.equal(queueLogs(app).filter(t => t.includes('丢弃')).length, 1);
  assert.match(queueLogs(app).at(-1), /与队尾相同，合并/);
  app.video.onended(); finishMotion(app);
  const played = [];
  for (let i = 0; i < 8 && face(app) !== 'D01'; i++) { played.push(face(app)); app.video.onended(); }
  assert.deepEqual(played, ids.slice(1));
});

test('holding screens wait for the queue to drain, and the latest one wins', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'});
  app.signal({type: 'state', state_id: 'R02'}); app.signal({type: 'state', state_id: 'T03'});
  app.signal({type: 'expression', expression_id: 'F19', mode: 'loop'});
  assert.equal(face(app), 'F02'); assert.match(app.get('live-queue').textContent, /播放中 A02/);
  app.video.onended(); finishMotion(app);
  assert.equal(face(app), 'F19'); assert.equal(app.video.loop, true); assert.equal(app.controller.faceOwner, 'signal');
  app.signal({type: 'state', state_id: 'R02'}); assert.equal(face(app), 'R02', 'nothing queued: shown at once');
});

test('stop, and any manual playback, clear the queue', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'}); app.signal({type: 'action', action_id: 'A03'});
  app.signal({type: 'stop'});
  assert.match(queueLogs(app).at(-1), /外部停止事件，清空 2 个/); app.video.onended?.(); app.frame(30);
  assert.equal(app.engine.status, 'stopped', 'A03 never started');
  app.signal({type: 'action', action_id: 'A02'}); app.signal({type: 'action', action_id: 'A03'});
  app.get('play').click(); assert.match(queueLogs(app).at(-1), /手动播放，清空 2 个/);
  app.video.onended(); finishMotion(app); assert.equal(app.engine.action.action_id, 1);
});

test('a face that never reports its end is skipped after a grace period', async () => {
  const app = await launch();
  app.signal({type: 'action', action_id: 'A02'}); app.signal({type: 'action', action_id: 'A03'});
  finishMotion(app); assert.equal(face(app), 'F02');
  for (let i = 0; i < 21; i++) app.frame(1);
  assert.match(queueLogs(app).at(-1), /A02 .*的表情 20 秒没播完，跳过/);
  assert.equal(face(app), 'F03'); assert.equal(app.engine.action.action_id, 2);
});

test('DOA compass waits for a signal and follows the latest direction independently of base movement', async () => {
  const app=await launch(),dial=app.get('doa-compass');
  assert.match(htmlSource,/<text x="80" y="15">后 360°<\/text>/);
  assert.match(htmlSource,/<text x="80" y="153">前 180°<\/text>/);
  assert.match(htmlSource,/<text x="20" y="83">左 270°<\/text>/);
  assert.match(htmlSource,/<text x="140" y="83">右 90°<\/text>/);
  assert.equal(app.get('doa-direction').textContent,'等待声源');
  assert.equal(dial.classList.contains('is-waiting'),true);
  app.stream.onopen();
  assert.equal(app.get('doa-direction').textContent,'等待声源','connecting does not invent a direction');
  for(const [angle,text] of [[0,'后方'],[45,'右后方'],[90,'右侧'],[135,'右前方'],[180,'前方'],[225,'左前方'],[270,'左侧'],[315,'左后方'],[359,'后方'],[202.4,'前方'],[202.5,'左前方']]){
    app.signal({type:'doa',source:'board',angle_deg:angle,frame:'world'});
    assert.equal(app.get('doa-direction').textContent,text+' · '+(angle||360)+'°');
    assert.equal(app.get('doa-signal-status').textContent,'最新声源方向');
    assert.equal(dial.classList.contains('is-waiting'),false);
    const rotation=Number(app.get('doa-pointer').style.transform.match(/rotate\(([-\d.]+)deg\)/)[1]);
    const error=(((rotation-angle)%360)+360)%360;
    assert.ok(Math.min(error,360-error)<1e-8,'pointer follows front=bottom, back=top, left=left and right=right');
  }
  assert.equal(app.heading.current,180,'the dial updates before the simulated base has turned');
  app.signal({type:'doa',source:'board',angle_deg:359,frame:'world'});
  const before=Number(app.get('doa-pointer').style.transform.match(/[-\d.]+/)[0]);
  app.signal({type:'doa',source:'board',angle_deg:1,frame:'world'});
  const after=Number(app.get('doa-pointer').style.transform.match(/[-\d.]+/)[0]);
  assert.equal(after-before,-358,'the pointer stays inside 0–360 instead of crossing zero');
  app.get('reset-all').click();
  assert.equal(app.get('doa-direction').textContent,'后方 · 1°','resetting the virtual base keeps the latest received DOA');
});

test('DOA disconnection grays the last direction and reconnect waits for a fresh signal', async () => {
  const app=await launch(),dial=app.get('doa-compass');app.stream.onopen();
  app.signal({type:'doa',source:'board',angle_deg:120,frame:'world'});
  app.stream.onerror();
  assert.equal(dial.classList.contains('is-offline'),true);
  assert.equal(app.get('doa-direction').textContent,'右前方 · 120°');
  assert.equal(app.get('doa-signal-status').textContent,'已断开 · 上次方向');
  app.stream.onopen();
  assert.equal(dial.classList.contains('is-offline'),true);
  app.signal({type:'board_status',source:'board',board_online:true});
  assert.equal(dial.classList.contains('is-offline'),true,'status alone cannot make an old angle fresh');
  app.signal({type:'doa',source:'board',angle_deg:90,frame:'world'});
  assert.equal(dial.classList.contains('is-offline'),false);
  app.signal({type:'board_status',source:'board',board_online:false});
  assert.equal(dial.classList.contains('is-offline'),true);
  app.signal({type:'doa',source:'board',angle_deg:180,frame:'world'});
  app.stream.emit('gap');
  assert.equal(dial.classList.contains('is-offline'),true);
});

test('manual DOA is identified as simulation and invalid signals cannot overwrite the compass', async () => {
  const app=await launch(),dial=app.get('doa-compass');
  app.get('doa').value='270';app.get('doa').oninput();
  assert.equal(app.get('doa-direction').textContent,'左侧 · 270°');
  assert.equal(app.get('doa-signal-status').textContent,'本地模拟方向');
  app.signal({type:'board_status',source:'board',board_online:false});
  assert.equal(dial.classList.contains('is-offline'),false,'board availability does not invalidate a local preview');
  for(const event of [{angle_deg:90,frame:'body'},{angle_deg:360,frame:'world'},{angle_deg:-1,frame:'world'}]){
    app.signal({type:'doa',source:'board',...event});
    assert.equal(app.get('doa-direction').textContent,'左侧 · 270°');
  }
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('DOA capture displays the rounded source field immediately and retains it during preview motion', async () => {
  const app=await launch();assert.equal(app.get('base-angle').textContent,'—');
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true});
  for(const [angle,display] of [[178.48410034179688,'178°'],[171.48956298828125,'171°'],[74.58151245117188,'75°'],[0,'0°'],[359.8,'360°']]){
    app.signal({type:'doa_observed',source:'board',src_global_deg:angle});
    assert.equal(app.get('base-angle').textContent,display);
    assert.ok(app.get('doa-direction').textContent.endsWith(' · '+display));
    const pointer=Number(app.get('doa-pointer').style.transform.match(/rotate\(([-\d.]+)deg\)/)[1]);
    assert.ok(Math.abs(((pointer-angle)%360+540)%360-180)<1e-8,'compass follows the unmirrored global source');
    assert.equal(app.heading.target,angle,'model uses the same source angle as the compass');
    const direction=app.get('doa-direction').textContent;
    app.signal({type:'doa',source:'board',angle_deg:90,frame:'world'});
    assert.equal(app.get('doa-direction').textContent,direction,'legacy board DOA cannot overwrite the captured source');
    assert.equal(app.heading.target,angle,'legacy board DOA cannot overwrite the model target');
    app.frame(10);
    assert.equal(app.controller.view.heading,angle,'model reaches the exact compass angle, including 0 and 360');
    app.get('doa').value='90';app.get('doa').oninput();app.frame(1);
    assert.equal(app.get('base-angle').textContent,display,'animation cannot overwrite the captured value');
  }
  for(const value of [NaN,-1,361,'90'])app.signal({type:'doa_observed',source:'board',src_global_deg:value});
  assert.equal(app.get('base-angle').textContent,'360°');
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.9',board_online:true});
  assert.equal(app.get('base-angle').textContent,'—','switching boards clears the previous observation');
});

test('DOA model, compass and manual 360-degree input share the new heading convention', async () => {
  const app=await launch();
  assert.equal(app.heading.current,180,'initial pose faces front');
  for(const [angle,text] of [[180,'前方 · 180°'],[270,'左侧 · 270°'],[0,'后方 · 360°'],[90,'右侧 · 90°']]){
    app.signal({type:'doa',source:'board',angle_deg:angle,frame:'world'});app.frame(10);
    assert.equal(app.heading.current,angle);
    assert.equal(app.controller.view.heading,angle);
    assert.equal(app.get('doa-direction').textContent,text);
  }
  app.get('doa').value='360';app.get('doa').oninput();app.frame(10);
  assert.equal(app.controller.view.heading,360);
  assert.equal(app.get('base-target').textContent,'目标 360°');
  assert.equal(app.get('doa-direction').textContent,'后方 · 360°');
  app.get('reset-all').click();app.frame(10);
  assert.equal(app.controller.view.heading,180,'reset faces front at 180 degrees');
});

test('the status bar shows CPU busy share, with the load average kept for the tooltip', async () => {
  const app = await launch();
  app.signal({type: 'board_status', source: 'board', board_online: true, cpu_temp_c: 40.2, cpu_pct: 6, load_1m: 0.5, uptime_s: 600});
  assert.equal(app.get('board-system').textContent, '40°C · CPU 6% · 开机 10 分');
  assert.equal(app.get('board-system').classList.contains('warn'), false);
  assert.match(app.get('board-system').title, /8 个核合计.*1 分钟平均负载 0\.50（8 核满载为 8）/);
  app.signal({type: 'board_status', source: 'board', cpu_pct: 95});
  assert.equal(app.get('board-system').classList.contains('warn'), true);
  assert.match(app.get('board-system').title, /CPU 占用偏高/);
});

test('the service panel renders every reported daemon and distinguishes missing, stopped and failed units', async () => {
  const app = await launch();
  app.signal({type:'board_status',source:'board',services:{robotd:'active',configd:'active',taskd:'failed',
    meetingd:'inactive',btd:'active',updaterd:'activating',pairingd:'not-found',vlmd:'masked',localviewd:'active'},
    service_cpu:{configd:1.2,btd:0,localviewd:3.4}});
  const rows = app.get('board-services').children;
  assert.equal(rows.length, 9, 'all server-reported services appear, including future daemons');
  assert.match(rows[1].textContent, /configd 1\.2%/);
  assert.equal(rows[2].classList.contains('down'), true);
  assert.match(rows[2].textContent, /故障/);
  assert.match(rows[3].textContent, /已停止/);
  assert.match(rows[4].textContent, /0\.0%/);
  assert.equal(rows[5].classList.contains('pending'), true);
  assert.match(rows[5].textContent, /启动中/);
  assert.match(rows[6].textContent, /未安装/);
  assert.equal(rows[6].classList.contains('down'), false);
  assert.equal(rows[6].classList.contains('unavailable'), true);
  assert.match(rows[7].textContent, /已屏蔽/);
  assert.match(rows[8].textContent, /localviewd 3\.4%/);
  app.signal({type:'board_status',source:'board',services:{voiced:'active'}});
  assert.equal(app.get('board-services').children.length, 1, 'a new snapshot replaces stale rows');
});

test('service stop/restart target the selected board, lock while pending and refresh state', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  app.signal({type:'board_status',source:'board',board_online:true,board_ip:'192.0.2.8',
    services:{taskd:'active',pairingd:'not-found',vlmd:'masked',configd:'activating'}});
  const rows=()=>app.get('board-services').children;
  assert.equal(rows()[0].children[2].textContent,'stop');
  assert.equal(rows()[0].children[3].textContent,'restart');
  for(const row of rows().slice(1)){
    assert.equal(row.children[2].disabled,true);
    assert.equal(row.children[3].disabled,true);
  }
  const stopped=rows()[0].children[2].click();
  assert.deepEqual(app.controls,[{cmd:'stop',service:'taskd',board_ip:'192.0.2.8'}]);
  assert.equal(rows()[0].children[2].disabled,true);
  assert.equal(rows()[0].children[3].disabled,true);
  await rows()[0].children[3].click();
  assert.equal(app.controls.length,1);
  app.signal({type:'board_status',source:'board',services:{taskd:'active'}});
  assert.equal(rows()[0].children[3].disabled,true,'SSE does not unlock an in-flight operation');
  resolveControl({ok:true,board_online:true,board_ip:'192.0.2.8',services:{taskd:'inactive'}});
  await stopped;
  assert.match(rows()[0].textContent,/已停止/);
  assert.equal(rows()[0].children[2].disabled,true);
  assert.equal(rows()[0].children[3].disabled,false,'restart can start a stopped service');
  const restarted=rows()[0].children[3].click();
  assert.equal(app.controls[1].cmd,'restart');
  resolveControl({ok:true,board_online:true,board_ip:'192.0.2.8',services:{taskd:'active'}});
  await restarted;
  assert.equal(rows()[0].children[2].disabled,false);
  app.stream.emit('error');
  assert.equal(rows()[0].children[3].disabled,true,'a disconnected bridge disables service writes');
  app.signal({type:'board_status',source:'board',board_online:true});
  assert.equal(rows()[0].children[3].disabled,false);
  app.signal({type:'board_status',source:'board',board_online:false});
  assert.equal(rows()[0].children[3].disabled,true,'offline status disables controls even without a service snapshot');
});

test('service errors are displayed and a late response cannot overwrite a newly selected board', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  app.signal({type:'board_status',source:'board',board_online:true,board_ip:'192.0.2.8',services:{taskd:'active'}});
  const pending=app.get('board-services').children[0].children[3].click();
  resolveControl({ok:false,error:'Job failed',board_online:true,board_ip:'192.0.2.8',services:{taskd:'failed'}});
  await pending;
  assert.match(app.get('error').textContent,/taskd.*restart.*Job failed/);
  assert.equal(app.get('board-services').children[0].children[3].disabled,false);
  const old=app.get('board-services').children[0].children[3].click();
  app.signal({type:'board_status',source:'board',board_online:true,board_ip:'192.0.2.9',services:{configd:'active'}});
  resolveControl({ok:true,board_online:true,board_ip:'192.0.2.8',services:{taskd:'active'}});
  await old;
  assert.match(app.get('board-host').textContent,/192\.0\.2\.9/);
  assert.match(app.get('board-services').children[0].textContent,/configd/);
});

test('servo test tabs switch independently, retain action controls and never submit a command just by switching', async () => {
  const app=await launch();
  assert.equal(app.get('servo-panel-action').hidden,false);assert.equal(app.get('servo-panel-base').hidden,true);
  app.get('action-test-select').value='joy';app.get('action-test-result').textContent='已有结果';
  app.get('servo-tab-base').click();
  assert.equal(app.get('servo-panel-action').hidden,true);assert.equal(app.get('servo-panel-base').hidden,false);
  assert.equal(app.get('servo-tab-base').attributes['aria-selected'],'true');
  app.get('servo-tab-base').onkeydown({key:'ArrowLeft',preventDefault(){}});
  assert.equal(app.get('servo-panel-action').hidden,false);assert.equal(app.get('servo-panel-base').hidden,true);
  assert.equal(app.get('servo-tab-action').attributes['aria-selected'],'true');
  assert.equal(app.get('action-test-select').value,'joy');assert.equal(app.get('action-test-result').textContent,'已有结果');
  assert.equal(app.controls.length,0);assert.equal(app.posts.length,0);
});

test('the action test dropdown lists all 21 presets and sends one selected board command, including repeats', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  const select=app.get('action-test-select');
  assert.equal(select.children.length,22);assert.equal(select.disabled,true);
  assert.deepEqual(select.children.slice(1).map(option=>option.value),JSON.parse(protocolJSON).ServoActionList.map(a=>a.action));
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true,services:{robotd:'active'}});
  assert.equal(select.disabled,false);
  select.value='joy';const pending=select.onchange();
  assert.deepEqual(app.controls,[{cmd:'action',label:'joy',board_ip:'192.0.2.8'}]);
  assert.equal(select.disabled,true);assert.match(app.get('action-test-result').textContent,/正在发送/);
  await select.onchange();assert.equal(app.controls.length,1);
  resolveControl({ok:true,board_ip:'192.0.2.8',command:'robotctl robot action joy',stdout:'task 55 queued'});
  await pending;
  assert.equal(select.value,'');assert.equal(select.disabled,false);
  assert.match(app.get('action-test-result').textContent,/已提交.*\nrobotctl robot action joy\ntask 55 queued/);
  assert.equal(app.engine.status,'idle','the HTTP response does not invent a board submission event');
  select.value='joy';const repeated=select.onchange();
  assert.equal(app.controls.length,2,'the same label can be selected again');
  resolveControl({ok:false,error:'动作命令失败',stderr:'MCU action is busy'});await repeated;
  assert.match(app.get('action-test-result').textContent,/MCU action is busy/);
  assert.equal(app.get('action-test-result').classList.contains('failed'),true);
});

test('action tests require a connected board and stale responses cannot replace the new board result', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  const select=app.get('action-test-select');
  select.value='joy';await select.onchange();assert.equal(app.controls.length,0);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true,services:{robotd:'active'}});
  select.value='joy';const pending=select.onchange();
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.9',board_online:true,services:{robotd:'active'}});
  resolveControl({ok:true,board_ip:'192.0.2.8',stdout:'old board result'});await pending;
  assert.doesNotMatch(app.get('action-test-result').textContent,/old board result/);
  app.signal({type:'board_status',source:'board',board_online:false});assert.equal(select.disabled,true);
  app.signal({type:'board_status',source:'board',board_online:true,auth_required:true});assert.equal(select.disabled,true);
});

test('base tests submit angle, speed and default forward or reverse only on Send and lock while pending', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  const submit=()=>app.get('base-test-form').onsubmit({preventDefault(){}});
  assert.equal(app.get('base-test-direction').value,'0');assert.equal(app.get('base-test-send').disabled,true);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true,services:{robotd:'active'}});
  app.get('servo-tab-base').click();
  assert.equal(app.controls.length,0,'tab switches and input edits do not send a command');
  const pending=submit();
  assert.deepEqual(app.controls,[{cmd:'base_rotate',angle:100,speed:210,direction:0,board_ip:'192.0.2.8'}]);
  for(const id of ['angle','speed','direction','send'])assert.equal(app.get('base-test-'+id).disabled,true);
  app.signal({type:'board_status',source:'board',board_online:true});await submit();assert.equal(app.controls.length,1);
  resolveControl({ok:true,command:'robotctl robot base-rotate 100 --speed 210',stdout:'accepted'});await pending;
  assert.equal(app.get('base-test-send').disabled,false);
  assert.match(app.get('base-test-result').textContent,/基座命令已提交\nrobotctl robot base-rotate 100 --speed 210\naccepted/);
  assert.doesNotMatch(app.get('base-test-result').textContent,/--reverse/);
  app.get('base-test-direction').value='1';const reverse=submit();
  assert.equal(app.controls[1].direction,1);assert.match(app.get('base-test-result').textContent,/--reverse/);
  resolveControl({ok:false,error:'基座命令失败',stderr:'MCU is not ready'});await reverse;
  assert.match(app.get('base-test-result').textContent,/MCU is not ready/);
  assert.equal(app.get('base-test-result').classList.contains('failed'),true);
  assert.equal(app.get('base-test-angle').value,'100');assert.equal(app.get('base-test-direction').value,'1');
});

test('base tests reject invalid inputs and offline boards, and ignore replies from a previously selected board', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  const submit=()=>app.get('base-test-form').onsubmit({preventDefault(){}});
  await submit();assert.equal(app.controls.length,0);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true,services:{robotd:'active'}});
  for(const [id,value] of [['angle',''],['angle','NaN'],['angle','361'],['angle','-1'],['speed',''],['speed','301'],['speed','1.5'],['direction','2']]){
    app.get('base-test-angle').value='100';app.get('base-test-speed').value='200';app.get('base-test-direction').value='0';
    app.get('base-test-'+id).value=value;await submit();
    assert.equal(app.controls.length,0);assert.equal(app.get('base-test-result').classList.contains('failed'),true);
  }
  app.get('base-test-angle').value='45.5';app.get('base-test-speed').value='0';app.get('base-test-direction').value='0';
  const pending=submit();assert.equal(app.controls[0].angle,45.5);assert.equal(app.controls[0].speed,0);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.9',board_online:true,services:{robotd:'active'}});
  resolveControl({ok:true,stdout:'old base response'});await pending;
  assert.equal(app.heading.target,180,'a previous board response cannot move the preview');
  assert.doesNotMatch(app.get('base-test-result').textContent,/old base response/);
  app.signal({type:'board_status',source:'board',board_online:true,auth_required:true});
  assert.equal(app.get('base-test-send').disabled,true);await submit();assert.equal(app.controls.length,1);
});

test('accepted base tests animate absolute targets in the requested direction without changing DOA observations', async () => {
  let resolveControl;
  const app=await launch({controlHandler:()=>new Promise(resolve=>{resolveControl=resolve;})});
  const submit=()=>app.get('base-test-form').onsubmit({preventDefault(){}});
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true,services:{robotd:'active'}});
  app.signal({type:'doa',angle_deg:30,frame:'world'});app.frame(10);
  const directionText=app.get('doa-direction').textContent;
  app.get('base-test-angle').value='270.9';
  const pending=submit();assert.equal(app.heading.target,30,'pending commands do not move the preview');
  resolveControl({ok:true});await pending;
  assert.equal(app.heading.target,270,'match the integer position sent by robotd');
  assert.equal(app.get('base-target').textContent,'目标 270°');
  app.frame(1);assert.equal(app.heading.current,90,'forward takes the positive path, even past 180 degrees');
  assert.equal(app.controller.view.heading,90);
  assert.equal(app.get('doa-direction').textContent,directionText,'base tests do not invent a sound-source observation');
  app.get('base-test-angle').value='150';app.get('base-test-direction').value='1';
  const reverse=submit();resolveControl({ok:true});await reverse;
  app.frame(1);assert.equal(app.heading.current,150,'the preview reaches the target without crossing the angle limits');
  app.get('base-test-angle').value='200';
  const failed=submit();resolveControl({ok:false,error:'rejected'});await failed;
  assert.equal(app.heading.target,150,'failed commands leave the existing preview alone');
  app.frame(10);assert.equal(app.heading.current,150);
});

test('a submission updates the action label and starts its body preview together, independently of the face', async () => {
  const app=await launch();
  assert.equal(app.get('live-action-label').textContent,'无');
  app.signal({type:'expression',source:'board',expression_id:'F05',mode:'once',action_id:'A05',emotion:'sad'});
  assert.equal(app.get('live-action-label').textContent,'无','a face and its simulated pairing are not a board submission');
  assert.equal(app.engine.status,'idle','emotion selection alone does not start an unlabelled body preview');
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'fear',action_id:'A14',task_id:'8',timestamp:'2026-11-13T05:29:21.029520Z'});
  assert.equal(app.get('live-action-label').textContent,'害怕 · fear');
  assert.match(app.get('live-action-label').title,/robotd.*任务 8/);
  assert.equal(app.engine.action.action,'fear');assert.equal(app.engine.status,'running');
  assert.equal(face(app),'F05','observation does not change the face');
  app.signal({type:'action_submitted',source:'board',service:'mediad',label:'future_action'});
  assert.equal(app.get('live-action-label').textContent,'future_action','raw labels do not require an F/A mapping');
  app.get('reset-all').click();
  assert.equal(app.get('live-action-label').textContent,'future_action','resetting the preview retains the board observation');
});

test('captured labels and facial animation switch immediately and old queue callbacks cannot rewind them', async () => {
  const app=await launch();
  app.signal({type:'action',action_id:'A02'});
  app.signal({type:'action',action_id:'A03'});
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'fear'});
  assert.equal(app.get('live-emotion').textContent,'害怕 · fear');assert.equal(face(app),'F14');
  const oldEnded=app.video.onended;
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'worry'});
  assert.equal(app.get('live-emotion').textContent,'烦忧 · worry');assert.equal(face(app),'F16');
  oldEnded();assert.equal(face(app),'F16','a stale video completion cannot restore an old expression');
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'fear',action_id:'A14'});
  assert.equal(app.get('live-action-label').textContent,'害怕 · fear');assert.equal(face(app),'F16');
  finishMotion(app);
  assert.equal(face(app),'F16','starting an older queued body motion cannot replace the latest face');
  app.video.onended();assert.equal(face(app),'D01');assert.equal(app.video.loop,true);
  assert.equal(app.get('live-emotion').textContent,'默认');
  app.signal({type:'state',state_id:'T03'});
  assert.equal(face(app),'D01','a holding screen cannot replace the live emotion screen');
  app.get('reset-all').click();
  assert.equal(app.get('live-emotion').textContent,'默认');assert.equal(face(app),'D01');
  assert.equal(app.get('live-action-label').textContent,'无');
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'worry'});
  assert.equal(face(app),'F16');assert.equal(app.get('live-emotion').textContent,'烦忧 · worry');
});

test('hope previews its paired body motion while its face returns to default independently', async () => {
  const app=await launch();
  app.signal({type:'expression',source:'board',expression_id:'F20',mode:'once',action_id:'A20',emotion:'hope'});
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'hope'});
  assert.equal(app.get('live-emotion').textContent,'盼望 · hope');
  assert.equal(face(app),'F20');
  assert.equal(app.engine.status,'idle');
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'hope',task_id:'16'});
  assert.equal(app.engine.action.action,'hope');assert.equal(app.engine.status,'running');
  app.video.onended();
  assert.equal(face(app),'D01');assert.equal(app.get('live-emotion').textContent,'默认');
  assert.equal(app.get('live-action-label').textContent,'盼望 · hope','face completion does not end the body motion');
  finishMotion(app);
  assert.equal(face(app),'D01');
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('an older queued motion cannot clear the latest action label before its own motion completes', async () => {
  const app=await launch();
  app.signal({type:'expression',source:'board',expression_id:'F02',mode:'once',action_id:'A02',emotion:'joy'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'joy',task_id:'1'});
  // A submission can arrive before its paired expression event.
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'hope',task_id:'2'});
  app.signal({type:'expression',source:'board',expression_id:'F20',mode:'once',action_id:'A20',emotion:'hope'});
  assert.equal(app.get('live-action-label').textContent,'盼望 · hope');
  for(let i=0;i<200&&app.engine.action.action==='joy';i++)app.frame(.1);
  assert.equal(app.engine.action.action,'hope');
  assert.equal(app.get('live-action-label').textContent,'盼望 · hope');
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('repeated action labels are bound to the newest queued preview rather than an older identical motion', async () => {
  const app=await launch();
  for(const [label,n,task] of [['joy','02','1'],['fear','14','2'],['joy','02','3']]){
    app.signal({type:'expression',source:'board',expression_id:'F'+n,mode:'once',action_id:'A'+n,emotion:label});
    app.signal({type:'action_submitted',source:'board',service:'robotd',label,task_id:task});
  }
  for(let i=0;i<200&&app.engine.action.action==='joy';i++)app.frame(.1);
  assert.equal(app.engine.action.action,'fear');
  assert.equal(app.get('live-action-label').textContent,'喜悦 · joy');
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
  app.signal({type:'expression',source:'board',expression_id:'F02',mode:'once',action_id:'A02',emotion:'joy'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'joy',task_id:'4'});
  assert.equal(app.get('live-action-label').textContent,'喜悦 · joy','a new capture after completion is displayed again');
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('consecutive identical labels with distinct tasks and timestamps are all played', async () => {
  const app=await launch();
  for(const task_id of ['101','102','103']){
    app.signal({type:'action_submitted',source:'board',service:'robotd',label:'hope',task_id,timestamp:'2026-11-13T08:00:00.000Z'});
  }
  assert.match(app.get('live-queue').textContent,/排队 2$/);
  for(let i=0;i<300&&app.engine.status==='running';i++){
    assert.equal(app.get('live-action-label').textContent,'盼望 · hope');
    app.frame(.1);
  }
  assert.equal(app.events.filter(e=>e.type==='action_started').length,3);
  assert.equal(app.events.filter(e=>e.type==='action_completed').length,3);
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('a new submission is processed after completion regardless of equal labels or close timestamps', async () => {
  const app=await launch();
  app.signal({type:'action_submitted',source:'board',service:'mediad',label:'accept',timestamp:'2026-11-13T08:00:00.000Z'});
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'accept',task_id:'99',timestamp:'2026-11-13T08:00:01.500Z'});
  assert.equal(app.get('live-action-label').textContent,'接受 · accept');
  assert.equal(app.engine.status,'running');
  finishMotion(app);
  assert.equal(app.events.filter(e=>e.type==='action_started').length,2);
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('repeated labels remain independent when emotion observations arrive between submissions', async () => {
  const app=await launch();
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'fear',timestamp:'2026-11-13T08:00:00.000Z'});
  app.signal({type:'action_submitted',source:'board',service:'mediad',label:'fear',timestamp:'2026-11-13T08:00:00.010Z'});
  app.frame(.5);
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'fear',timestamp:'2026-11-13T08:00:00.500Z'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'fear',task_id:'99',timestamp:'2026-11-13T08:00:00.510Z'});
  assert.match(app.get('live-queue').textContent,/排队 1$/);
  finishMotion(app);
  assert.equal(app.events.filter(e=>e.type==='action_started').length,2);
  assert.equal(app.get('live-action-label').textContent,'无');
});

test('an expression without a successful submission leaves the action empty, and a shorter body motion can finish before its face', async () => {
  const app=await launch();
  // Real log sequence: 16:07:34 selected ponder without either service's successful submission.
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'ponder',timestamp:'2026-11-13T08:07:34.483583Z'});
  assert.equal(face(app),'F04');assert.equal(app.get('live-action-label').textContent,'无');
  assert.equal(app.engine.status,'idle');
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'accept'});
  app.signal({type:'action_submitted',source:'board',service:'robotd',label:'accept',task_id:'100'});
  assert.equal(app.get('live-action-label').textContent,'接受 · accept');
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
  assert.equal(face(app),'F07');assert.equal(app.video.paused,false,'the 4 s face is independent of the shorter body motion');
});

test('all 21 submitted motions have a label throughout playback and clear only after the latest motion ends', async () => {
  const app=await launch(),catalog=JSON.parse(catalogJSON),protocol=JSON.parse(protocolJSON).ServoActionList;
  for(const [index,action] of protocol.entries()){
    const meta=catalog.actions.find(item=>item.protocol_id===action.action_id);
    app.signal({type:'expression',source:'board',expression_id:meta.screen_id,action_id:meta.id,emotion:action.action,mode:'once'});
    assert.notEqual(app.engine.status,'running','selection alone does not trigger an unlabelled motion');
    app.signal({type:'action_submitted',source:'board',service:'robotd',label:action.action,task_id:String(index+1)});
    assert.equal(app.engine.status,'running');
    for(let i=0;i<300&&app.engine.status==='running';i++){
      assert.equal(app.get('live-action-label').textContent,meta.name+' · '+action.action);
      app.frame(.1);
    }
    assert.equal(app.engine.status,'completed');assert.equal(app.get('live-action-label').textContent,'无');
  }
});

test('all supplied emotion labels resolve independently of preview pairing and repeated captures do not restart the clip', async () => {
  const app=await launch();
  for(const [label,id,text] of [['interested','F19','感兴趣'],['hope','F20','盼望'],['alert','F21','警惕'],
                               ['awake','D02','默认唤醒'],['idle','D01','默认待机']]){
    app.signal({type:'emotion_observed',source:'board',service:'mediad',label});
    assert.equal(face(app),id);assert.equal(app.get('live-emotion').textContent,text+' · '+label);
    const calls=app.video.playCalls;
    app.signal({type:'emotion_observed',source:'board',service:'mediad',label});
    assert.equal(app.video.playCalls,calls,'duplicate records for one label keep playing the current clip');
  }
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'future_label'});
  assert.equal(app.get('live-emotion').textContent,'future_label');
  assert.equal(app.controller.view.video,null,'unknown labels clear the previous face rather than misrepresent it');
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'joy'});
  assert.equal(face(app),'F02');assert.equal(app.controller.view.video,app.video);
});

test('board log dropdown lists displayed services and filters existing and new logs by a multi-selection', async () => {
  const app=await launch();
  const services=Object.fromEntries(['robotd','voiced','visiond','waked','translated','mediad','configd',
    'taskd','meetingd','btd','updaterd','pairingd','vlmd','localviewd'].map(name=>[name,'active']));
  app.signal({type:'board_status',source:'board',board_online:true,services});
  assert.equal(app.get('log-service-options').children.length,14);
  assert.ok(app.get('log-service-localviewd'));
  const emit=(service,message)=>app.signal({type:'board_log',source:'board',service,logger:'shared::module',message});
  emit('voiced','voice log');emit('taskd','task log');emit('configd','config log');
  const rows=()=>app.get('event-list').children;
  const visible=()=>rows().filter(row=>!row.hidden);
  app.get('board-log-filter').click();
  assert.equal(app.get('board-log-menu').hidden,false);
  assert.equal(visible().length,3,'all board logs are initially visible; local and simulator entries are excluded');
  const select=(name,checked)=>{const input=app.get('log-service-'+name);input.checked=checked;input.onchange();};
  select('taskd',true);
  assert.deepEqual(visible().map(row=>row.dataset.service),['taskd']);
  assert.equal(app.get('board-log-filter').textContent,'板端(1) ▾');
  select('voiced',true);
  assert.deepEqual(new Set(visible().map(row=>row.dataset.service)),new Set(['voiced','taskd']));
  emit('configd','new excluded log');emit('taskd','new included log');
  assert.equal(visible().length,3,'new rows follow the active selection');
  assert.equal(rows()[0].hidden,false);assert.equal(rows()[1].hidden,true);
  app.signal({type:'board_status',source:'board',cpu_pct:12});
  assert.equal(app.get('log-service-voiced').checked,true,'status refreshes preserve selections');
  app.get('log-services-all').click();
  assert.equal(visible().length,5);
  assert.equal(app.get('log-services-all').attributes['aria-pressed'],'true');
  select('taskd',true);select('taskd',false);
  assert.equal(visible().length,5,'clearing the last selection returns to all board logs');
  app.document.querySelectorAll('[data-logfilter]').find(b=>b.dataset.logfilter==='all').click();
  assert.equal(app.get('board-log-menu').hidden,true);
  assert.ok(visible().some(row=>row.dataset.source==='simulator'),'global All still includes simulated events');
  app.get('board-log-filter').click();
  app.document.emit('keydown',{key:'Escape'});
  assert.equal(app.get('board-log-menu').hidden,true);
  emit('localviewd','local view ready');
  select('localviewd',true);
  assert.deepEqual(visible().map(row=>row.dataset.service),['localviewd']);
});

test('local simulation tabs work offline and every action starts immediately without board commands', async () => {
  const app=await launch(),select=app.get('simulation-action-select');
  assert.equal(select.children.length,22);
  assert.equal(select.disabled,false);
  assert.equal(app.get('simulation-panel-emotion').hidden,true);
  app.get('simulation-tab-emotion').click();
  assert.equal(app.get('simulation-panel-action').hidden,true);
  assert.equal(app.get('simulation-tab-emotion').attributes['aria-selected'],'true');
  app.get('simulation-tab-emotion').onkeydown({key:'Home',preventDefault(){}});
  assert.equal(app.get('simulation-panel-action').hidden,false);
  for(const item of JSON.parse(catalogJSON).actions){
    select.value=item.id;select.onchange();
    assert.equal(app.engine.snapshot().actionId,item.protocol_id);
    assert.equal(app.engine.status,'running');
    assert.equal(select.value,'','the same action can be selected again');
    assert.match(app.get('live-action-label').title,/本地动作模拟/);
    app.frame(.2);select.value=item.id;select.onchange();
    assert.equal(app.engine.status,'running','an identical choice restarts the current motion');
    finishMotion(app);
    assert.equal(app.get('live-action-label').textContent,'无','a restarted motion still clears its label');
  }
  assert.equal(face(app),'D01','body simulations do not change the emotion');
  finishMotion(app);
  assert.equal(app.get('live-action-label').textContent,'无');
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('every local face plays immediately, repeated choices restart, and one-shot faces return to default', async () => {
  const app=await launch(),select=app.get('simulation-emotion-select');
  const catalog=JSON.parse(catalogJSON),faces=[...catalog.expressions,...catalog.states];
  assert.equal(select.children.length,faces.length+1);
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'fear'});
  for(const item of faces){
    select.value=item.id;select.onchange();
    assert.equal(face(app),item.id);
    assert.equal(app.video.paused,false);
    assert.equal(select.value,'');
    assert.match(app.get('live-emotion').title,/本地情绪模拟/);
    const calls=app.video.playCalls;
    select.value=item.id;select.onchange();
    assert.equal(app.video.playCalls,calls+1,'even identical choices play again');
    if(item.id==='D01')assert.equal(app.video.loop,true);
    else{app.video.onended();assert.equal(face(app),'D01');assert.equal(app.get('live-emotion').textContent,'默认');}
  }
  assert.equal(app.engine.status,'idle','emotion preview never starts a body motion');
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('local emotion and action previews run independently and board captures can resume', async () => {
  const app=await launch();
  assert.equal(app.get('simulation-linked').checked,false);
  const choose=(kind,id)=>{const select=app.get('simulation-'+kind+'-select');select.value=id;select.onchange();};
  choose('action','A02');app.frame(.3);
  choose('emotion','F14');
  assert.equal(app.engine.snapshot().actionId,1);assert.equal(app.engine.status,'running');
  choose('action','A20');assert.equal(face(app),'F14');assert.equal(app.engine.snapshot().actionId,19);
  app.signal({type:'emotion_observed',source:'board',service:'mediad',label:'joy'});
  assert.equal(face(app),'F02');
  assert.match(app.get('live-emotion').title,/mediad/);
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('optional local linkage pairs every action and face in either direction without board commands', async () => {
  const app=await launch(),linked=app.get('simulation-linked');
  const choose=(kind,id)=>{const select=app.get('simulation-'+kind+'-select');select.value=id;select.onchange();};
  linked.checked=true;
  assert.equal(app.engine.status,'idle','checking linkage alone does not start playback');
  for(const item of JSON.parse(catalogJSON).actions){
    choose('action',item.id);
    assert.equal(face(app),item.screen_id);
    assert.equal(app.engine.snapshot().actionId,item.protocol_id);
    assert.equal(app.engine.status,'running');
    const calls=app.video.playCalls;
    choose('emotion',item.screen_id);
    assert.equal(app.video.playCalls,calls+1);
    assert.equal(face(app),item.screen_id);
    assert.equal(app.engine.snapshot().actionId,item.protocol_id);
    assert.equal(app.engine.status,'running');
    assert.match(app.get('simulation-result').textContent,/联动模拟/);
    finishMotion(app);assert.equal(app.get('live-action-label').textContent,'无');
  }
  choose('emotion','F14');
  linked.checked=false;
  choose('action','A02');assert.equal(face(app),'F14','unchecking restores independent action selection');
  choose('emotion','F20');assert.equal(app.engine.snapshot().actionId,1,'unlinked face does not replace motion');
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('linked faces without a paired action stop stale motion rather than inventing a match', async () => {
  const app=await launch();app.get('simulation-linked').checked=true;
  const choose=(kind,id)=>{const select=app.get('simulation-'+kind+'-select');select.value=id;select.onchange();};
  for(const id of ['D01','D02',...JSON.parse(catalogJSON).states.map(item=>item.id)]){
    choose('action','A02');choose('emotion',id);
    assert.equal(face(app),id);
    assert.equal(app.engine.status,'stopped');
    assert.equal(app.get('live-action-label').textContent,'无');
    assert.match(app.get('simulation-result').textContent,/无对应动作/);
  }
  assert.deepEqual(app.controls,[]);assert.deepEqual(app.posts,[]);
});

test('the perf panel shows exactly four metrics and keeps missing timings empty', async () => {
  const app = await launch();
  app.signal({type: 'metric', source: 'board', turn_id: 't1', metrics: {server_first_ms: 682, e2e_ms: 1431, doa_ms: 0.42, intent_ms: 3601, reply_s: 1.8}});
  app.signal({type: 'metric', source: 'board', turn_id: 't2', metrics: {server_first_ms: 558}, note: '人声没有高出环境声'});
  const summary = app.get('perf-summary').children.map(c => c.textContent);
  assert.match(summary[0], /^首词 中位1431 ms.*1 轮$/);
  assert.match(summary[1], /^服务端 中位682 ms.*1 轮$/, 'a turn missing its first word stays out of statistics until validated');
  const [newest] = app.get('perf-rows').children;
  assert.equal(newest.children[1].textContent, '-');
  assert.equal(newest.children[1].title, '未测到：人声没有高出环境声');
  assert.equal(newest.children[2].textContent, '558ms');
  assert.equal(app.get('perf-summary').children.length, 4);
  assert.equal(newest.children.length, 5);
  assert.equal(newest.children[4].textContent, '-');
  assert.equal(newest.children[4].title, '未测到同轮说话开始通知或 DOA 方向');
  assert.match(summary[3], /^DOA 中位0\.42 ms.*1 轮$/);
});

test('face positions are not logged and do not disturb the screen', async () => {
  const app = await launch();
  const before = app.events.length;
  app.signal({type: 'faces', source: 'board', faces: [{id: 1, bbox: [0, 0, 1, 1]}]});
  assert.equal(app.events.length, before);
  assert.equal(face(app), 'D01');
});

test('the status bar shows NPU load and says when the CPU is throttled', async () => {
  const app = await launch();
  app.signal({type: 'board_status', source: 'board', cpu_temp_c: 60, cpu_pct: 20, npu_pct: 7, cpu_mhz: 2208, cpu_mhz_full: 2208, uptime_s: 600});
  assert.equal(app.get('board-system').textContent, '60°C · CPU 20% · NPU 7% · 开机 10 分');
  assert.equal(app.get('board-system').classList.contains('warn'), false);
  app.signal({type: 'board_status', source: 'board', cpu_mhz: 408});
  assert.equal(app.get('board-system').textContent, '60°C · CPU 20% · NPU 7% · 降频 408 MHz · 开机 10 分');
  assert.equal(app.get('board-system').classList.contains('warn'), true);
  assert.match(app.get('board-system').title, /过热降频到 408 MHz（满频 2208 MHz）/);
});


test('first word below server time invalidates the whole turn and preserves raw evidence', async () => {
  const app = await launch();
  const samples=[[322,512,4012],[1881,496,4933],[30,616,3382],[20,952,3430],[846,808,3525],[1482,643,2298],[1362,559,2152]];
  samples.forEach(([e2e_ms,server_first_ms,intent_ms],i)=>app.signal({type:'metric',source:'board',turn_id:'t'+i,metrics:{e2e_ms,server_first_ms,intent_ms}}));
  const stats=app.get('perf-summary').children.map(c=>c.textContent);
  assert.match(stats[0],/^首词 中位1422 msP90 1761\.3ms4 轮$/);
  assert.match(stats[1],/^服务端 中位601 ms.*4 轮$/);
  assert.match(stats[2],/^意图 中位2911\.5 ms.*4 轮$/);
  const rows=app.get('perf-rows').children;
  const invalid=rows.filter(r=>r.className==='perf-invalid');
  assert.equal(invalid.length,3);
  assert.deepEqual(invalid.map(r=>r.children[1].textContent),['20ms','30ms','322ms']);
  assert.match(invalid[0].children[0].textContent,/无效/);
  assert.match(invalid[0].title,/首词 20ms < 服务端 952ms.*整轮作废/);
});

test('validation waits for both timings, handles either order, and accepts equality', async () => {
  const app = await launch();
  const metric=(turn_id,metrics)=>app.signal({type:'metric',source:'board',turn_id,metrics});
  const stats=()=>app.get('perf-summary').children.map(c=>c.textContent);
  metric('bad',{e2e_ms:20,intent_ms:3000,doa_ms:1});
  assert.ok(stats().every(s=>s.endsWith('0 轮')));
  assert.equal(app.get('perf-rows').children[0].className,'perf-pending');
  metric('bad',{server_first_ms:952});
  assert.ok(stats().every(s=>s.endsWith('0 轮')));
  assert.equal(app.get('perf-rows').children[0].className,'perf-invalid');
  metric('good',{server_first_ms:616,intent_ms:3382,doa_ms:0.5});
  assert.ok(stats().every(s=>s.endsWith('0 轮')));
  metric('good',{e2e_ms:616});
  assert.ok(stats().every(s=>s.endsWith('1 轮')));
  assert.match(stats()[0],/^首词 中位616 ms/);
  assert.match(stats()[3],/^DOA 中位0\.5 ms/);
  metric('bad',{intent_ms:9000});
  assert.ok(stats().every(s=>s.endsWith('1 轮')));
});

test('fixed logs stream split UTF-8 records, keep text literal, stop on board switch and surface errors',async()=>{
  let requests=0,signal,finish;
  const wire=new TextEncoder().encode(JSON.stringify({state:'running'})+'\n'+JSON.stringify({line:'中文 <script>alert(1)</script>'})+'\n'+JSON.stringify({line:'第二条日志'})+'\n');
  const app=await launch({logHandler:async(payload,s)=>{
    requests++;signal=s;assert.equal(payload.board_ip,'192.0.2.8');assert.match(payload.command,/journalctl.*grep/);
    let step=0;
    return {ok:true,body:{getReader:()=>({read:async()=>{
      if(step++===0)return {value:wire.slice(0,48),done:false};
      if(step===2)return {value:wire.slice(48),done:false};
      return new Promise(resolve=>{finish=resolve;});
    },cancel:async()=>{}})}};
  }});
  assert.equal(app.get('fixed-log-command').value,'','command is empty until entered or a tag is selected');
  app.get('fixed-log-tags').children[0].click();
  const submit=()=>app.get('fixed-log-form').onsubmit({preventDefault(){}});
  await submit();assert.equal(requests,0);assert.equal(app.get('fixed-log-status').textContent,'请先连接主板');
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true});
  const pending=submit();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.get('fixed-log-output').textContent,'中文 <script>alert(1)</script>\n\n第二条日志\n\n');
  assert.equal(app.get('fixed-log-start').disabled,true);
  app.get('fixed-log-clear').click();assert.equal(app.get('fixed-log-output').textContent,'');assert.equal(signal.aborted,false);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.9',board_online:true});
  assert.equal(signal.aborted,true);assert.equal(app.get('fixed-log-stop').disabled,true);
  finish({done:true});await pending;
  const failed=await launch({logHandler:async()=>({ok:false,json:async()=>({error:'不支持的日志命令'})})});
  failed.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true});
  failed.get('fixed-log-tags').children[0].click();
  await failed.get('fixed-log-form').onsubmit({preventDefault(){}});
  assert.equal(failed.get('fixed-log-status').textContent,'不支持的日志命令');
  assert.equal(failed.get('fixed-log-start').disabled,false);
});

test('fixed log tags save, update, survive reload and delete without starting remote commands',async()=>{
  const entries=new Map(),storage={getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value)};
  const app=await launch({storage});
  const key='robot-lab.fixed-log-tags.v2';
  app.get('fixed-log-name').value='语音错误';app.get('fixed-log-command').value="journalctl -u voiced -f | grep ERROR";
  app.get('fixed-log-save').click();
  assert.equal(app.get('fixed-log-tags').children.length,4);
  assert.equal(JSON.parse(entries.get(key))[3].name,'语音错误');
  app.get('fixed-log-command').value='tail -F /tmp/voice.log';app.get('fixed-log-save').click();
  assert.equal(JSON.parse(entries.get(key)).length,4,'same name updates rather than duplicates');
  const reloaded=await launch({storage});
  const tag=reloaded.get('fixed-log-tags').children.find(node=>node.textContent==='语音错误');
  tag.click();
  assert.equal(reloaded.get('fixed-log-command').value,'tail -F /tmp/voice.log');
  assert.equal(reloaded.get('fixed-log-name').value,'语音错误');
  assert.equal(reloaded.get('fixed-log-tags').children[3].attributes['aria-pressed'],'true');
  assert.equal(reloaded.controls.length,0);assert.equal(reloaded.posts.length,0);
  reloaded.get('fixed-log-delete').click();
  assert.equal(reloaded.get('fixed-log-tags').children.length,3);
  assert.equal(reloaded.get('fixed-log-command').value,'tail -F /tmp/voice.log','deleting a tag preserves editable command text');
  for(let i=0;i<3;i++){reloaded.get('fixed-log-tags').children[0].click();reloaded.get('fixed-log-delete').click();}
  const empty=await launch({storage});assert.equal(empty.get('fixed-log-tags').children.length,0,'deleted tags do not reappear on reload');
});

test('fixed log tags reject empty inputs and report unavailable storage without claiming a save',async()=>{
  const app=await launch({storage:{getItem:()=>'{invalid json',setItem:()=>{throw new Error('quota');}}});
  assert.equal(app.get('fixed-log-tags').children.length,3,'corrupt storage falls back to the default');
  app.get('fixed-log-name').value='';app.get('fixed-log-save').click();
  assert.match(app.get('fixed-log-status').textContent,/请输入标签/);
  app.get('fixed-log-name').value='<img src=x>';app.get('fixed-log-command').value='journalctl -f';app.get('fixed-log-save').click();
  assert.match(app.get('fixed-log-status').textContent,/无法保存/);
  assert.equal(app.get('fixed-log-tags').children.length,3);
});

test('route presets migrate existing tags and preserve edits and deletions',async()=>{
  const entries=new Map([['robot-lab.fixed-log-tags.v1',JSON.stringify([
    {name:'自定义',command:'journalctl -f'},{name:'L1 路由',command:'journalctl -u voiced -f'}
  ])]]);
  const storage={getItem:key=>entries.get(key)??null,setItem:(key,value)=>entries.set(key,value)};
  const app=await launch({storage});
  const tags=app.get('fixed-log-tags').children;
  assert.deepEqual(tags.map(t=>t.textContent),['自定义','L1 路由','L2 路由']);
  assert.equal(tags[1].title,'journalctl -u voiced -f');
  assert.match(tags[2].title,/intent L2 .*calls/);
  assert.equal(app.get('fixed-log-command').value,'');
  tags[2].click();app.get('fixed-log-delete').click();
  const next=await launch({storage});
  assert.deepEqual(next.get('fixed-log-tags').children.map(t=>t.textContent),['自定义','L1 路由']);
});

test('fixed log tags toggle multiple selections and stream all selected commands with labels',async()=>{
  let payload;
  const storage={getItem:()=>JSON.stringify([{name:'DOA',command:'journalctl -u voiced -f'},{name:'动作',command:'journalctl -u robotd -f'}]),setItem(){}};
  const app=await launch({storage,logHandler:async p=>{
    payload=p;let read=false;
    const bytes=new TextEncoder().encode([{state:'running'},{label:'DOA',line:'90.29'},{label:'动作',line:'joy'},{state:'ended',exit_code:0}].map(JSON.stringify).join('\n')+'\n');
    return {ok:true,body:{getReader:()=>({read:async()=>read?{done:true}:(read=true,{done:false,value:bytes}),cancel:async()=>{}})}};
  }});
  app.get('fixed-log-tags').children[0].click();
  app.get('fixed-log-tags').children[1].click();
  assert.deepEqual(app.get('fixed-log-tags').children.map(node=>node.attributes['aria-pressed']),['true','true']);
  app.signal({type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true});
  await app.get('fixed-log-form').onsubmit({preventDefault(){}});
  assert.deepEqual(payload,{board_ip:'192.0.2.8',commands:[{name:'DOA',command:'journalctl -u voiced -f'},{name:'动作',command:'journalctl -u robotd -f'}]});
  assert.equal(app.get('fixed-log-output').textContent,'[DOA] 90.29\n\n[动作] joy\n\n');
  app.get('fixed-log-tags').children[0].click();
  assert.deepEqual(app.get('fixed-log-tags').children.map(node=>node.attributes['aria-pressed']),['false','true']);
  assert.equal(app.get('fixed-log-command').value,'','deselecting a tag clears the command field');
  assert.equal(app.get('fixed-log-start').disabled,false);
  await app.get('fixed-log-form').onsubmit({preventDefault(){}});
  assert.equal(payload.command,'journalctl -u robotd -f','deselecting a tag must not run its command');
  app.get('fixed-log-tags').children[1].click();
  assert.equal(app.get('fixed-log-command').value,'','deselecting the final tag also clears the command');
  assert.deepEqual(app.get('fixed-log-tags').children.map(node=>node.attributes['aria-pressed']),['false','false']);
});

test('fixed log editor stays hidden until Add is clicked and saved tags work with it closed',async()=>{
  const app=await launch();
  assert.equal(app.get('fixed-log-editor').hidden,true);
  assert.equal(app.get('fixed-log-command').required,false,'a hidden blank field cannot block selecting saved commands');
  app.get('fixed-log-tags').children[0].click();
  assert.equal(app.get('fixed-log-editor').hidden,true,'selecting a tag does not expose the editor');
  assert.match(app.get('fixed-log-command').value,/journalctl/);
  app.get('fixed-log-add').click();
  assert.equal(app.get('fixed-log-editor').hidden,false);
  assert.equal(app.get('fixed-log-add').attributes['aria-expanded'],'true');
  assert.equal(app.get('fixed-log-command').required,true);
  app.get('fixed-log-add').click();
  assert.equal(app.get('fixed-log-editor').hidden,true);
  assert.equal(app.get('fixed-log-add').textContent,'添加');
  assert.equal(app.get('fixed-log-command').required,false);
});

test('sync actual heading once per connection without inventing a DOA',async()=>{
  let calls=0;
  const board={type:'board_status',source:'board',board_ip:'192.0.2.8',board_online:true};
  const app=await launch({headingHandler:()=>({board_ip:board.board_ip,source:'base',angle_deg:20*++calls})});
  app.signal(board);
  await new Promise(resolve=>setImmediate(resolve));
  app.frame(0.1);
  assert.equal(app.controller.view.heading,20);
  assert.equal(app.get('base-angle').textContent,'—');
  app.signal(board);
  assert.equal(calls,1);
  app.signal({...board,board_online:false});
  app.signal(board);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.heading.current,40);
});

test('ignore an older snapshot after live DOA or board switch',async()=>{
  const pending=[];
  const app=await launch({headingHandler:()=>new Promise(resolve=>pending.push(resolve))});
  const online=board_ip=>app.signal({type:'board_status',source:'board',board_ip,board_online:true});
  online('192.0.2.8');
  await new Promise(resolve=>setImmediate(resolve));
  app.signal({type:'doa_observed',source:'board',src_global_deg:89});
  pending.shift()({board_ip:'192.0.2.8',source:'base',angle_deg:25});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.heading.target,89);
  online('192.0.2.9');
  await new Promise(resolve=>setImmediate(resolve));
  online('192.0.2.10');
  await new Promise(resolve=>setImmediate(resolve));
  pending.pop()({board_ip:'192.0.2.10',source:'doa',angle_deg:74.6});
  pending.pop()({board_ip:'192.0.2.9',source:'base',angle_deg:300});
  await new Promise(resolve=>setImmediate(resolve));
  app.frame(0.1);
  assert.equal(app.heading.current,74.6);
  assert.equal(app.get('base-angle').textContent,'75°');
  assert.match(app.get('doa-direction').textContent,/75°/);
});

test('exhibition switch reads on connect, writes only on user change and verifies the board',async()=>{
  const board_ip='192.0.2.8';
  let enabled=true;
  const app=await launch({fallbackHandler:()=>({board_ip,enabled}),controlHandler:async request=>{
    if(request.enabled)return {ok:false,error:'设置失败'};
    enabled=request.enabled;
    return {ok:true};
  }});
  const toggle=app.get('board-fallback');
  app.signal({type:'board_status',board_ip,board_online:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(toggle.checked,true);
  assert.equal(app.controls.length,0);
  toggle.checked=false;
  const writing=toggle.onchange();
  assert.equal(toggle.disabled,true);
  await writing;
  assert.deepEqual(app.controls[0],{cmd:'fallback',enabled:false,board_ip});
  assert.equal(toggle.checked,false);
  assert.equal(toggle.disabled,false);
  toggle.checked=true;
  await toggle.onchange();
  assert.equal(toggle.checked,false);
  assert.equal(app.get('error').textContent,'设置失败');
  app.signal({type:'board_status',board_ip,board_online:false});
  assert.equal(toggle.disabled,true);
});

test('late exhibition status cannot overwrite an unknown state on another board',async()=>{
  let finish;
  const app=await launch({fallbackHandler:()=>finish?{}:new Promise(resolve=>{finish=resolve;})});
  const online=board_ip=>app.signal({type:'board_status',board_ip,board_online:true});
  online('192.0.2.8');
  await new Promise(resolve=>setImmediate(resolve));
  online('192.0.2.9');
  finish({board_ip:'192.0.2.8',enabled:true});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(app.get('board-fallback').disabled,true);
  assert.equal(app.get('fallback-status').textContent,'未知');
});

test('both exhibition transitions recenter the model and dial without sending a rotation',async()=>{
  const board_ip='192.0.2.8';
  let enabled=false;
  const app=await launch({fallbackHandler:()=>({board_ip,enabled}),controlHandler:async request=>{
    enabled=request.enabled;
    return {ok:true};
  }});
  const toggle=app.get('board-fallback');
  app.signal({type:'board_status',board_ip,board_online:true});
  await new Promise(resolve=>setImmediate(resolve));
  for(const angle of [90,270]){
    app.signal({type:'doa_observed',source:'board',src_global_deg:angle});
    app.frame(2);
    assert.equal(app.heading.current,angle);
    toggle.checked=!enabled;
    await toggle.onchange();
    assert.equal(app.heading.target,180);
    assert.equal(app.get('doa-pointer').style.transform,'rotate(180deg)');
    assert.equal(app.get('doa-direction').textContent,'前方 · 180°');
    assert.equal(app.get('base-angle').textContent,'180°');
    assert.match(app.get('doa-signal-status').textContent,/回正/);
    app.frame(2);
    assert.equal(app.controller.view.heading,180);
  }
  assert.deepEqual(app.controls.map(c=>c.cmd),['fallback','fallback']);
});

test('a mismatched mode or newer live DOA prevents a stale recenter',async()=>{
  const board_ip='192.0.2.8';
  let enabled=false;
  const app=await launch({fallbackHandler:()=>({board_ip,enabled}),controlHandler:async()=>({ok:true})});
  app.signal({type:'board_status',board_ip,board_online:true});
  await new Promise(resolve=>setImmediate(resolve));
  const toggle=app.get('board-fallback');
  app.signal({type:'doa_observed',source:'board',src_global_deg:77});
  toggle.checked=true;
  await toggle.onchange();
  assert.equal(app.heading.target,77);
  enabled=true;
  toggle.checked=true;
  const pending=toggle.onchange();
  app.signal({type:'doa_observed',source:'board',src_global_deg:240});
  await pending;
  assert.equal(app.heading.target,240);
  assert.equal(app.get('doa-pointer').style.transform,'rotate(240deg)');
});

test('slot button requires an online SSH board, confirmation and a single submission',async()=>{
  const board_ip='192.0.2.8';
  const app=await launch({controlHandler:async()=>({ok:false,error:'主板已变化'})});
  const button=app.get('slot-switch');
  await button.click();
  assert.equal(app.controls.length,0);
  app.signal({type:'board_status',board_ip,board_online:true});
  app.window.confirm=message=>{assert.ok(message.includes(board_ip));return false;};
  await button.click();
  assert.equal(app.controls.length,0);
  app.window.confirm=()=>true;
  const pending=button.click();
  assert.equal(button.disabled,true);
  button.click();
  await pending;
  assert.deepEqual(app.controls,[{cmd:'switch_slot',board_ip,confirmed:true}]);
  assert.match(app.get('error').textContent,/主板已变化/);
  assert.equal(button.disabled,false);
});

test('SSH console requires a selected board and prevents duplicate launches',async()=>{
  const app=await launch({controlHandler:async()=>({ok:true})});
  const button=app.get('ssh-terminal');
  await button.click();
  assert.equal(app.controls.length,0);
  const board_ip='192.0.2.7';
  app.signal({type:'board_status',board_ip,board_online:true});
  const pending=button.click();
  assert.equal(button.disabled,true);
  button.click();
  await pending;
  assert.deepEqual(app.controls,[{cmd:'ssh_terminal',board_ip}]);
  assert.equal(button.disabled,false);
});

test('slot follows actual boot, reconnect and selected host, ignoring late results',async()=>{
  let calls=0,finish;
  const app=await launch({slotHandler:()=>{
    calls++;
    if(calls===1)return new Promise(resolve=>{finish=resolve;});
    return {board_ip:'192.0.2.9',slot:calls===2?'A':'B',partlabel:calls===2?'system_a':'system_b'};
  }});
  const badge=app.get('board-slot');
  const status=async(board_ip,uptime_s,board_online=true)=>{
    app.signal({type:'board_status',source:'board',board_ip,board_online,uptime_s});
    await new Promise(resolve=>setImmediate(resolve));
  };
  await status('192.0.2.8',100);
  await status('192.0.2.9',200);
  finish({board_ip:'192.0.2.8',slot:'B'});
  await status('192.0.2.9',205);
  assert.equal(calls,2);
  assert.equal(badge.textContent,'槽位 A');
  assert.match(badge.title,/system_a/);
  await status('192.0.2.9',10);
  assert.equal(badge.textContent,'槽位 B');
  await status('192.0.2.9',15,false);
  assert.equal(badge.textContent,'槽位 —');
  await status('192.0.2.9',20);
  assert.equal(calls,4);
  assert.equal(badge.textContent,'槽位 B');
  assert.equal(app.controls.length,0);
});

test('ADB networking checks the selected serial and works without an SSH connection',async()=>{
  let enabled=true;
  const requests=[];
  const app=await launch({networkHandler:payload=>{
    requests.push(payload);
    enabled=payload.enabled??enabled;
    return {ok:true,serial:'ABC',enabled};
  }});
  const button=app.get('wifi-toggle');
  app.window.confirm=message=>{assert.match(message,/ABC/);assert.match(message,/有线网络/);return false;};
  await button.click();
  assert.deepEqual(requests,[{}]);
  app.window.confirm=()=>true;
  const pending=button.click();
  button.click();
  await pending;
  assert.ok(button.classList.contains('offline'));
  await button.click();
  assert.ok(button.classList.contains('active'));
  assert.deepEqual(requests,[{},{},{serial:'ABC',enabled:false},{},{serial:'ABC',enabled:true}]);
});
