// Renders original PDF pages with pdf.js. Used for the "Original pages" view of PDF books.
let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('/vendor/pdfjs/legacy/pdf.min.mjs').then((lib) => {
      lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/legacy/pdf.worker.min.mjs';
      return lib;
    });
  }
  return pdfjsPromise;
}

// Where pdf.js finds its data. Scanned pages are mostly JBIG2, CCITT fax or JPEG 2000 images, which it decodes
// with the WebAssembly modules in wasm/: without them those pages draw blank.
const DOCUMENT_OPTIONS = {
  cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
  wasmUrl: '/vendor/pdfjs/wasm/', iccUrl: '/vendor/pdfjs/iccs/',
};

/**
 * Draws one page of a PDF on a new canvas, `maxSide` pixels along its longer side, fetching only the parts
 * of the file that page needs. The page number is kept within the document; returns { canvas, page }.
 */
export async function renderPdfPage(url, pageNumber, maxSide) {
  const pdfjs = await loadPdfjs();
  const task = pdfjs.getDocument({ url, ...DOCUMENT_OPTIONS, disableAutoFetch: true, disableStream: true });
  try {
    const doc = await task.promise;
    const number = Math.min(Math.max(1, Math.round(pageNumber) || 1), doc.numPages);
    const page = await doc.getPage(number);
    const base = page.getViewport({ scale: 1 });
    const viewport = page.getViewport({ scale: maxSide / Math.max(base.width, base.height) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    await page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport }).promise;
    return { canvas, page: number };
  } finally {
    await task.destroy();
  }
}

/** Whether part of a drawn page is in colour: a picture, rather than print on paper, however yellowed the paper. */
function colourful(canvas, r, dpr) {
  const side = 48;
  const probe = document.createElement('canvas');
  probe.width = side;
  probe.height = side;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(canvas, r.x * dpr, r.y * dpr, r.w * dpr, r.h * dpr, 0, 0, side, side);
  const d = ctx.getImageData(0, 0, side, side).data;
  let vivid = 0;
  for (let i = 0; i < d.length; i += 4) {
    const max = Math.max(d[i], d[i + 1], d[i + 2]);
    if (max > 40 && (max - Math.min(d[i], d[i + 1], d[i + 2])) / max > 0.35) vivid++;
  }
  return vivid > side * side * 0.15;
}

export class PdfPageView {
  constructor(container, canvas) {
    this.container = container;
    this.scroller = container.querySelector('.scroller');
    this.canvas = canvas;
    this.doc = null;
    this.pageNumber = 1;
    this.fit = 'page'; // page | width
    // The way the pages last turned, 1 or -1: the page that way is drawn ahead.
    this.step = 1;
    // Pages drawn as printed, or being drawn, by page number: the one shown and its two neighbours at most.
    this.drawn = new Map();
  }

  async open(url) {
    const pdfjs = await loadPdfjs();
    this.task = pdfjs.getDocument({ url, ...DOCUMENT_OPTIONS });
    this.doc = await this.task.promise;
    return this.doc.numPages;
  }

  get numPages() { return this.doc?.numPages || 0; }

  /** Device-space rectangles of the raster images drawn on a page, found by walking its operator list. */
  async imageRects(page, viewport) {
    const pdfjs = await loadPdfjs();
    const { OPS } = pdfjs;
    const ops = await page.getOperatorList();
    const rects = [];
    const stack = [];
    let ctm = viewport.transform.slice();
    // Local matrix helpers: pdf.js's own point transform mutates in place since v5.
    const mul = (m1, m2) => [
      m1[0] * m2[0] + m1[2] * m2[1], m1[1] * m2[0] + m1[3] * m2[1],
      m1[0] * m2[2] + m1[2] * m2[3], m1[1] * m2[2] + m1[3] * m2[3],
      m1[0] * m2[4] + m1[2] * m2[5] + m1[4], m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
    ];
    const apply = ([x, y], m) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];
    const unitBox = (m) => {
      const pts = [[0, 0], [1, 0], [0, 1], [1, 1]].map((p) => apply(p, m));
      const xs = pts.map((p) => p[0]);
      const ys = pts.map((p) => p[1]);
      return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
    };
    for (let i = 0; i < ops.fnArray.length; i++) {
      const fn = ops.fnArray[i];
      const args = ops.argsArray[i];
      switch (fn) {
        case OPS.save: stack.push(ctm); break;
        case OPS.restore: ctm = stack.pop() || ctm; break;
        case OPS.transform: ctm = mul(ctm, args); break;
        case OPS.paintFormXObjectBegin: stack.push(ctm); if (args[0]) ctm = mul(ctm, args[0]); break;
        case OPS.paintFormXObjectEnd: ctm = stack.pop() || ctm; break;
        case OPS.paintImageXObject: case OPS.paintInlineImageXObject: case OPS.paintJpegXObject: rects.push(unitBox(ctm)); break;
        case OPS.paintImageXObjectRepeat: {
          const [, scaleX, scaleY, positions] = args;
          for (let j = 0; j < positions.length; j += 2) rects.push(unitBox(mul(ctm, [scaleX, 0, 0, scaleY, positions[j], positions[j + 1]])));
          break;
        }
        default: break;
      }
    }
    return rects.filter((r) => r.w > 4 && r.h > 4);
  }

  /** What sets the size a page is drawn at now, with a key that differs when any of it does. */
  drawSize() {
    const fit = this.fit;
    const availW = this.scroller.clientWidth - 8;
    const availH = this.scroller.clientHeight - 12;
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    return { fit, availW, availH, dpr, key: `${fit} ${availW}x${availH} ${dpr}` };
  }

  /**
   * Starts drawing a page as printed onto a canvas of its own, at `size`, and keeps the drawing in this.drawn. Its
   * promise gives { page, viewport, canvas, dpr }, or null when the drawing was dropped or cancelled.
   */
  draw(pageNumber, size) {
    const doc = this.doc;
    const old = this.drawn.get(pageNumber);
    if (old) this.drop(old);
    const entry = { pageNumber, key: size.key, task: null, canvas: null, ahead: false, done: false, dropped: false };
    entry.promise = (async () => {
      const page = await doc.getPage(pageNumber);
      if (entry.dropped) return null;
      const base = page.getViewport({ scale: 1 });
      const scale = size.fit === 'width' ? size.availW / base.width : Math.min(size.availW / base.width, size.availH / base.height);
      const viewport = page.getViewport({ scale });
      const canvas = (entry.canvas = document.createElement('canvas'));
      canvas.width = Math.floor(viewport.width * size.dpr);
      canvas.height = Math.floor(viewport.height * size.dpr);
      const ctx = canvas.getContext('2d', { alpha: false });
      ctx.setTransform(size.dpr, 0, 0, size.dpr, 0, 0);
      entry.task = page.render({ canvasContext: ctx, viewport });
      try {
        await entry.task.promise;
      } catch (err) {
        if (err?.name === 'RenderingCancelledException') return null;
        throw err;
      } finally {
        entry.task = null;
      }
      return entry.dropped ? null : { page, viewport, canvas, dpr: size.dpr };
    })();
    // A drawing that fails or is cancelled leaves the cache, so the page is drawn again when it is wanted. This also
    // catches the failure of a drawing made ahead that no turn waits for.
    const settle = (drawing) => { entry.done = true; if (!drawing) this.drop(entry); };
    entry.promise.then(settle, () => settle(null));
    this.drawn.set(pageNumber, entry);
    return entry;
  }

  /** Takes a drawing out of the cache, stops it if it is still running and empties its canvas, as one can take 50 MB. */
  drop(entry) {
    entry.dropped = true;
    if (entry.task) { try { entry.task.cancel(); } catch { /* ignore */ } }
    if (entry.canvas) { entry.canvas.width = 0; entry.canvas.height = 0; }
    if (this.drawn.get(entry.pageNumber) === entry) this.drawn.delete(entry.pageNumber);
  }

  /**
   * Keeps the drawings of use around the page about to be shown: those at the current size of the page and its two
   * neighbours. One still running is kept only for this page and the page to be drawn ahead of it, so after a jump
   * or a quick run of turns the pdf.js worker is not busy with a page that will not be shown.
   */
  prune(pageNumber, key) {
    for (const entry of [...this.drawn.values()]) {
      const near = Math.abs(entry.pageNumber - pageNumber) <= 1;
      const wanted = entry.pageNumber === pageNumber || entry.pageNumber === pageNumber + this.step;
      if (entry.key !== key || !near || (!entry.done && !wanted)) this.drop(entry);
    }
  }

  /**
   * Draws the next page in the direction of the last turn ahead of time, so the next turn only has to show it. It starts
   * after the shown page is painted, so it never holds up a turn. A drawing made ahead that fails or is cancelled is
   * only dropped.
   */
  drawAhead(token) {
    requestAnimationFrame(() => setTimeout(() => {
      if (token !== this.renderToken || !this.doc) return;
      const pageNumber = this.pageNumber + this.step;
      if (pageNumber < 1 || pageNumber > this.doc.numPages) return;
      const size = this.drawSize();
      // Nothing to draw for a view that has been hidden meanwhile, or that has the page already.
      if (size.availW <= 0 || size.availH <= 0 || this.drawn.get(pageNumber)?.key === size.key) return;
      const entry = this.draw(pageNumber, size);
      entry.ahead = true;
      // In the dark theme the page's pictures are found ahead too: finding them makes pdf.js decode the page again.
      if (this.invert) entry.promise.then((d) => { if (d) (d.pictures ||= this.pictures(d)).catch(() => {}); }, () => {});
    }, 0));
  }

  async render(pageNumber, invert) {
    if (!this.doc) return;
    const previous = this.pageNumber;
    this.pageNumber = Math.min(Math.max(1, pageNumber), this.doc.numPages);
    // A turn back draws the page before ahead. A turn forward, a jump and a first show draw the page after.
    if (this.pageNumber !== previous) this.step = this.pageNumber === previous - 1 ? -1 : 1;
    const token = (this.renderToken = (this.renderToken || 0) + 1);
    this.invert = !!invert;
    const size = this.drawSize();
    this.prune(this.pageNumber, size.key);
    // The page on screen stays until the next one is drawn: a scan can take a moment to decode, and an e-ink screen
    // should not flash a blank page meanwhile. A page drawn ahead is shown as it is, and one still being drawn ahead
    // is waited for.
    let entry = this.drawn.get(this.pageNumber);
    let drawing;
    try {
      if (!entry) entry = this.draw(this.pageNumber, size);
      drawing = await entry.promise;
    } catch (err) {
      // A page drawn ahead that failed is drawn again for the turn, so only the turn's own drawing can fail it.
      if (!entry.ahead) throw err;
      if (token !== this.renderToken) return;
      drawing = await this.draw(this.pageNumber, size).promise;
    }
    if (!drawing || token !== this.renderToken) return;
    if (await this.present(drawing, invert, token)) this.drawAhead(token);
  }

  /** The parts of a drawn page that stay as printed in the dark theme: its photographs and plates in colour. */
  async pictures({ page, viewport, canvas, dpr }) {
    const rects = await this.imageRects(page, viewport);
    // Images that cover the page are a scan of it, which is inverted along with it, but for those in colour.
    if (rects.reduce((sum, r) => sum + r.w * r.h, 0) < viewport.width * viewport.height * 0.85) return rects;
    return rects.filter((r) => colourful(canvas, r, dpr));
  }

  /** Puts a drawn page on screen, inverted when asked. False when a newer turn came in meanwhile. */
  async present(drawing, invert, token) {
    const { viewport, canvas: off, dpr } = drawing;
    let rects = [];
    if (invert) {
      // Dark theme: invert the page but paste the photographs back as they were. They are found once per drawing, so
      // showing the same drawing again, such as after a turn back, does not walk the page's operators again.
      try { rects = await (drawing.pictures ||= this.pictures(drawing)); } catch { rects = []; drawing.pictures = null; }
      if (token !== this.renderToken) return false;
    }
    const canvas = this.canvas;
    canvas.width = off.width;
    canvas.height = off.height;
    canvas.style.width = `${Math.floor(viewport.width)}px`;
    canvas.style.height = `${Math.floor(viewport.height)}px`;
    canvas.classList.remove('inverted');
    const ctx = canvas.getContext('2d', { alpha: false });
    if (invert) {
      ctx.filter = 'invert(1) hue-rotate(180deg)';
      ctx.drawImage(off, 0, 0);
      ctx.filter = 'none';
      for (const r of rects) {
        const x = Math.floor(r.x * dpr), y = Math.floor(r.y * dpr), w = Math.ceil(r.w * dpr), h = Math.ceil(r.h * dpr);
        ctx.drawImage(off, x, y, w, h, x, y, w, h);
      }
    } else {
      ctx.drawImage(off, 0, 0);
    }
    this.scroller.scrollTop = 0;
    return true;
  }

  destroy() {
    // A turn still waiting stops here, and every drawing is stopped and its canvas emptied.
    this.renderToken = (this.renderToken || 0) + 1;
    for (const entry of [...this.drawn.values()]) this.drop(entry);
    this.task?.destroy();
    this.task = null;
    this.doc = null;
  }
}
