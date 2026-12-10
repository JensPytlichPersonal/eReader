// Pictures of scanned pages for the reflowed text: a page's images laid over one another as the PDF paints them,
// scaled down to a size the reader shows whole. Works on pdf.js image data ({width, height, kind, data}).
import { KIND_GRAY_8BPP } from './png.js';

const KIND_GRAY_1BPP = 1;
const KIND_RGB = 2;
const KIND_RGBA = 3;
export const PICTURE_WIDTH = 800;

/**
 * Lay a page's images over a white page, in the order given (the PDF's paint order), each over its box, at most
 * `maxWidth` pixels wide and in the page's proportions. Each output pixel takes the average of the image pixels under
 * it, weighted by their alpha, so fine lines stay clean when scaled down; an image with fewer pixels than the output
 * is stretched. As an Internet Archive scan paints a page: a low-resolution colour background, then the ink in high
 * resolution with a soft mask, which pdf.js gives as alpha.
 * @param {Array<{img: {width: number, height: number, kind: number, data: Uint8Array}, x: number, top: number, w: number, h: number}>} layers
 *   their boxes in page space, top down
 * @param {{width: number, height: number}} page
 * @returns {{width: number, height: number, kind: number, data: Uint8Array}} RGB
 */
export function composePage(layers, page, maxWidth = PICTURE_WIDTH) {
  // As wide as the sharpest image has pixels across the page, up to the most.
  const sharpest = Math.max(1, ...layers.map(({ img, w }) => Math.round(img.width * page.width / w)));
  const W = Math.min(maxWidth, sharpest);
  const H = Math.max(1, Math.round(W * page.height / page.width));
  const sx = W / page.width;
  const sy = H / page.height;
  const out = new Float32Array(W * H * 3).fill(255);
  for (const { img, x, top, w, h } of layers) {
    const { width: iw, height: ih, kind, data } = img;
    if (kind !== KIND_RGB && kind !== KIND_RGBA && kind !== KIND_GRAY_1BPP) throw new Error(`Unsupported image kind ${kind}`);
    // The image pixels under each output column and row of the box: at least one.
    const span = (from, size, n) => {
      const a = Math.min(n - 1, Math.max(0, Math.floor((from / size) * n)));
      return [a, Math.max(a + 1, Math.min(n, Math.floor(((from + 1) / size) * n)))];
    };
    const left = x * sx;
    const right = (x + w) * sx;
    const upper = top * sy;
    const lower = (top + h) * sy;
    const cols = [];
    const ox0 = Math.max(0, Math.round(left));
    const ox1 = Math.min(W, Math.round(right));
    for (let ox = ox0; ox < ox1; ox++) cols.push(span(ox - left, right - left, iw));
    const rowBytes = (iw + 7) >> 3;
    for (let oy = Math.max(0, Math.round(upper)); oy < Math.min(H, Math.round(lower)); oy++) {
      const [ya, yb] = span(oy - upper, lower - upper, ih);
      for (let ox = ox0; ox < ox1; ox++) {
        const [xa, xb] = cols[ox - ox0];
        let r = 0, g = 0, b = 0, alpha = 0;
        for (let yy = ya; yy < yb; yy++) {
          if (kind === KIND_RGBA) {
            for (let i = (yy * iw + xa) * 4, end = (yy * iw + xb) * 4; i < end; i += 4) {
              const a = data[i + 3];
              r += data[i] * a; g += data[i + 1] * a; b += data[i + 2] * a; alpha += a;
            }
          } else if (kind === KIND_RGB) {
            for (let i = (yy * iw + xa) * 3, end = (yy * iw + xb) * 3; i < end; i += 3) {
              r += data[i] * 255; g += data[i + 1] * 255; b += data[i + 2] * 255; alpha += 255;
            }
          } else {
            for (let xx = xa; xx < xb; xx++) {
              const v = ((data[yy * rowBytes + (xx >> 3)] >> (7 - (xx & 7))) & 1) * 255 * 255;
              r += v; g += v; b += v; alpha += 255;
            }
          }
        }
        // Premultiplied sums: the layer's average colour, laid over what is there by its average alpha.
        const n = (yb - ya) * (xb - xa) * 255;
        const keep = 1 - alpha / n;
        const o = (oy * W + ox) * 3;
        out[o] = r / n + out[o] * keep;
        out[o + 1] = g / n + out[o + 1] * keep;
        out[o + 2] = b / n + out[o + 2] * keep;
      }
    }
  }
  const rgb = new Uint8Array(W * H * 3);
  for (let i = 0; i < rgb.length; i++) rgb[i] = Math.max(0, Math.min(255, Math.round(out[i])));
  return { width: W, height: H, kind: KIND_RGB, data: rgb };
}

const luma = (d, i) => 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
// A blank page has under one pixel in a hundred that differs from its typical brightness by more than a fifth of the
// range. Measured on an Internet Archive scan: its blank pages came to 0.5 % at most (a name written in pen), a title
// page to 5 % and its line drawings to 14 % and more.
const BLANK_STEP = 48;
const BLANK_SHARE = 0.01;
// The most two channels of a pixel may differ for it to count as grey: enough for the tint of old paper.
const GREY_SPREAD = 64;
// A cover is in colour all over. Measured on two scans: their covers had 13 to 85 % of their pixels coloured, their
// text pages 0.1 % at most, and a title page with a coloured mark 0.3 %.
const COVER_COLOUR = 0.01;

/** The share of a picture's pixels (RGB, from composePage) that are coloured, not grey. */
function colouredShare(pic) {
  const n = pic.width * pic.height;
  const d = pic.data;
  let coloured = 0;
  for (let i = 0; i < n * 3; i += 3) {
    if (Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]) > GREY_SPREAD) coloured++;
  }
  return n ? coloured / n : 0;
}

/** Whether a page picture is in colour as a cover is, not a page of text with a coloured mark or two. */
export function isColourPicture(pic) {
  return colouredShare(pic) >= COVER_COLOUR;
}

/**
 * Whether a page picture (RGB, from composePage) is blank: paper, with perhaps a speck, a stain or a mark in pen.
 * Its typical brightness is its median, so a dark cover is no more blank than a white page.
 */
export function isBlankPicture(pic) {
  const n = pic.width * pic.height;
  if (!n) return true;
  const counts = new Uint32Array(256);
  for (let i = 0; i < n; i++) counts[Math.round(luma(pic.data, i * 3))]++;
  let median = 0;
  for (let seen = 0; median < 255 && seen + counts[median] < n / 2; median++) seen += counts[median];
  let differ = 0;
  for (let v = 0; v < 256; v++) if (Math.abs(v - median) > BLANK_STEP) differ += counts[v];
  return differ < n * BLANK_SHARE;
}

/**
 * The picture in shades of grey when it holds no colour but the tint of the paper: at most one pixel in a thousand
 * is coloured. As a PNG it takes about a third of the room. Else null.
 */
export function greyPicture(pic) {
  if (colouredShare(pic) > 0.001) return null;
  const n = pic.width * pic.height;
  const d = pic.data;
  const grey = new Uint8Array(n);
  for (let i = 0; i < n; i++) grey[i] = Math.round(luma(d, i * 3));
  return { width: pic.width, height: pic.height, kind: KIND_GRAY_8BPP, data: grey };
}
