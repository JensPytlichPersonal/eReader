import { test, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { PdfPageView } from '../public/js/pdf-view.js';

// Stand-ins for the browser's canvases, screen and frames, so the page view runs as it does on a page.
function fakeCanvas() {
  const canvas = { width: 300, height: 150, style: {}, classList: { remove() {} }, shown: [] };
  const ctx = { canvas, filter: 'none', setTransform() {}, drawImage: (source) => canvas.shown.push(source) };
  canvas.getContext = () => ctx;
  return canvas;
}

const GLOBALS = ['document', 'window', 'requestAnimationFrame'];
const saved = Object.fromEntries(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const put = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
put('document', { createElement: () => fakeCanvas() });
put('window', { devicePixelRatio: 2 });
put('requestAnimationFrame', (callback) => setTimeout(callback, 0));

// A drawing made ahead that fails or is cancelled must not reach the page as an unhandled rejection.
const unhandled = [];
const onUnhandled = (reason) => unhandled.push(reason);
process.on('unhandledRejection', onUnhandled);

after(() => {
  process.off('unhandledRejection', onUnhandled);
  for (const name of GLOBALS) {
    if (saved[name]) Object.defineProperty(globalThis, name, saved[name]);
    else delete globalThis[name];
  }
});
afterEach(async () => {
  await frames();
  assert.deepEqual(unhandled.splice(0), []);
});

/** Lets the frame after a page is shown pass, and the drawing ahead start. */
const frames = () => new Promise((resolve) => setTimeout(resolve, 10));

const cancelled = () => Object.assign(new Error('Rendering cancelled'), { name: 'RenderingCancelledException' });

/** A PDF whose pages finish drawing when the test says so. `drawings` lists every drawing started, in order. */
function fakeDoc(numPages) {
  const drawings = [];
  return {
    numPages,
    drawings,
    async getPage(pageNumber) {
      return {
        getViewport: ({ scale }) => ({ width: 600 * scale, height: 800 * scale, transform: [scale, 0, 0, -scale, 0, 800 * scale] }),
        render({ canvasContext }) {
          const drawing = { pageNumber, canvas: canvasContext.canvas, cancelled: false };
          drawing.promise = new Promise((resolve, reject) => { drawing.finish = resolve; drawing.fail = reject; });
          drawing.cancel = () => { drawing.cancelled = true; drawing.fail(cancelled()); };
          drawings.push(drawing);
          return { promise: drawing.promise, cancel: drawing.cancel };
        },
      };
    },
  };
}

function setup(numPages = 10) {
  const scroller = { clientWidth: 608, clientHeight: 812, scrollTop: 40 };
  const screen = fakeCanvas();
  const view = new PdfPageView({ querySelector: () => scroller }, screen);
  view.doc = fakeDoc(numPages);
  const { drawings } = view.doc;
  /** The pages drawn so far, in order. */
  const pages = () => drawings.map((d) => d.pageNumber);
  /** The last drawing started of a page. */
  const drawingOf = (pageNumber) => drawings.findLast((d) => d.pageNumber === pageNumber);
  /** The drawing now on screen. */
  const onScreen = () => drawings.find((d) => d.canvas === screen.shown.at(-1));
  /** Shows a page that is not drawn yet, finishing its drawing, and lets the drawing ahead start. */
  async function show(pageNumber, invert = false) {
    const shown = view.render(pageNumber, invert);
    await frames();
    drawingOf(pageNumber).finish();
    await shown;
    await frames();
  }
  return { view, scroller, screen, drawings, pages, drawingOf, onScreen, show };
}

test('a turn forward shows the page drawn ahead without drawing it again', async () => {
  const { view, scroller, pages, drawingOf, onScreen, show } = setup();
  await show(5);
  assert.equal(onScreen().pageNumber, 5);
  assert.equal(scroller.scrollTop, 0);
  assert.deepEqual(pages(), [5, 6], 'the page after is drawn once the page is shown');
  drawingOf(6).finish();
  await view.render(6, false);
  assert.equal(onScreen().pageNumber, 6);
  assert.deepEqual(pages(), [5, 6]);
  await frames();
  assert.deepEqual(pages(), [5, 6, 7]);
});

test('a turn that comes while the page is drawn ahead waits for that drawing, with the page before on screen', async () => {
  const { view, pages, drawingOf, onScreen, show } = setup();
  await show(5);
  const turned = view.render(6, false);
  await frames();
  assert.deepEqual(pages(), [5, 6], 'no second drawing of the page');
  assert.equal(onScreen().pageNumber, 5);
  drawingOf(6).finish();
  await turned;
  assert.equal(onScreen().pageNumber, 6);
});

test('a turn back draws the page before ahead, and lets go of the page after', async () => {
  const { view, pages, drawingOf, onScreen, show } = setup();
  await show(5);
  drawingOf(6).finish();
  await view.render(6, false);
  await frames();
  drawingOf(7).finish();
  await view.render(5, false);
  assert.equal(onScreen().pageNumber, 5, 'the page shown before is still drawn');
  assert.equal(drawingOf(7).canvas.width, 0, 'two pages away');
  await frames();
  assert.deepEqual(pages(), [5, 6, 7, 4]);
  drawingOf(4).finish();
  await view.render(4, false);
  await frames();
  assert.deepEqual(pages(), [5, 6, 7, 4, 3]);
});

test('a jump stops the drawing ahead, and at most three pages stay drawn', async () => {
  const { view, drawings, drawingOf, onScreen, show } = setup(60);
  for (let n = 1; n <= 6; n++) {
    if (n === 1) await show(1);
    else { drawingOf(n).finish(); await view.render(n, false); await frames(); }
    assert.ok(drawings.filter((d) => d.canvas.width > 0).length <= 3, `page ${n}`);
  }
  const ahead = drawingOf(7);
  const jumped = view.render(40, false);
  assert.ok(ahead.cancelled);
  assert.equal(ahead.canvas.width, 0);
  await frames();
  drawingOf(40).finish();
  await jumped;
  assert.equal(onScreen().pageNumber, 40);
  assert.deepEqual(drawings.filter((d) => d.canvas.width > 0).map((d) => d.pageNumber), [40]);
  await frames();
  assert.equal(drawings.at(-1).pageNumber, 41);
  // A jump back is not a turn back: reading goes on forward from there.
  const back = view.render(10, false);
  assert.ok(drawingOf(41).cancelled);
  await frames();
  drawingOf(10).finish();
  await back;
  await frames();
  assert.equal(drawings.at(-1).pageNumber, 11);
});

test('a quick run of turns stops the drawing of a page turned past', async () => {
  const { view, drawingOf, onScreen, show } = setup();
  await show(5);
  const first = view.render(6, false);
  const second = view.render(7, false);
  await frames();
  assert.ok(drawingOf(6).cancelled);
  drawingOf(7).finish();
  await Promise.all([first, second]);
  assert.equal(onScreen().pageNumber, 7);
});

test('a drawing ahead that fails is dropped, and the turn draws the page again', async () => {
  const { view, pages, drawingOf, onScreen, show } = setup();
  await show(5);
  drawingOf(6).fail(new Error('broken'));
  await frames();
  let turned = view.render(6, false);
  await frames();
  assert.deepEqual(pages(), [5, 6, 6]);
  drawingOf(6).finish();
  await turned;
  assert.equal(onScreen().pageNumber, 6);

  // The same when it fails while the turn waits for it.
  await frames();
  turned = view.render(7, false);
  drawingOf(7).fail(new Error('broken'));
  await frames();
  assert.deepEqual(pages(), [5, 6, 6, 7, 7]);
  drawingOf(7).finish();
  await turned;
  assert.equal(onScreen().pageNumber, 7);
});

test('the turn\'s own drawing still fails the turn', async () => {
  const { view, drawingOf } = setup();
  const shown = view.render(5, false);
  await frames();
  drawingOf(5).fail(new Error('broken'));
  await assert.rejects(shown, /broken/);
});

test('a new size or fit draws the page again', async () => {
  const { view, scroller, pages, drawingOf, onScreen, show } = setup();
  await show(5);
  drawingOf(6).finish();
  scroller.clientWidth = 1000;
  const resized = view.render(5, false);
  assert.equal(drawingOf(6).canvas.width, 0);
  await frames();
  drawingOf(5).finish();
  await resized;
  assert.deepEqual(pages(), [5, 6, 5]);
  assert.equal(onScreen(), drawingOf(5));
  await frames();
  view.fit = 'width';
  view.render(6, false);
  await frames();
  assert.deepEqual(pages(), [5, 6, 5, 6, 6], 'the page ahead at the old fit is not used');
  drawingOf(6).finish();
});

test('showing the same page again, such as in another theme, uses its drawing and finds its pictures once', async () => {
  const { view, screen, pages, drawingOf, show } = setup();
  let walks = 0;
  view.imageRects = async () => { walks++; return []; };
  await show(5, true);
  drawingOf(6).finish();
  await view.render(5, false);
  await view.render(5, true);
  await view.render(5, true);
  assert.deepEqual(pages(), [5, 6]);
  await frames();
  assert.equal(walks, 2, 'once for page 5, and once for page 6, found ahead in the dark theme');
  assert.equal(screen.getContext().filter, 'none');
});

test('the first and last pages draw nothing ahead past the ends', async () => {
  const { view, pages, drawingOf, show } = setup(3);
  await show(3);
  assert.deepEqual(pages(), [3], 'nothing after the last page');
  const back = view.render(2, false);
  await frames();
  drawingOf(2).finish();
  await back;
  await frames();
  drawingOf(1).finish();
  await view.render(1, false);
  await frames();
  assert.deepEqual(pages(), [3, 2, 1], 'nothing before the first page');
});

test('destroy stops the drawings and lets go of their canvases', async () => {
  const { view, drawings, drawingOf, onScreen, show } = setup();
  await show(5);
  const waiting = view.render(6, false);
  view.destroy();
  assert.ok(drawingOf(6).cancelled);
  await waiting;
  assert.equal(onScreen().pageNumber, 5);
  assert.deepEqual(drawings.map((d) => d.canvas.width), [0, 0]);
});
