// Going back into the open book when the home screen app starts again. iOS ends a home screen app that
// has been in the background for a while, and the next launch opens the app's start address, the library.
// The place in the book is kept already (see reader.js); this keeps which book was open.
//
// localStorage holds the id of the book open in the reader. sessionStorage marks that a page has loaded in
// this run of the app: it is empty when the app starts again, but not on the way from a book back to the
// library, so only a fresh start goes back into the book.

const OPEN_BOOK = 'ereader.open-book';
const STARTED = 'ereader.started';
// A book's id is 16 hex digits (see the upload in server/routes/books.js), so nothing else kept under the
// key becomes an address.
const BOOK_ID = /^[0-9a-f]{16}$/;

/**
 * Where the app goes as it starts: the reader for `openBook`, when the page runs as a home screen app and
 * nothing has loaded in this run of it yet; else null. Only the home screen app, as a new browser tab also
 * starts with nothing in sessionStorage, and a book read in another tab must not open in it.
 */
export function resumeTarget({ standalone, started, openBook }) {
  return standalone === true && !started && typeof openBook === 'string' && BOOK_ID.test(openBook) ? `/read/${openBook}` : null;
}

// Storage can throw, in private mode or when it is full or blocked. Then nothing is noted, and the app
// starts at the library as it did before.
function markStarted() {
  try { sessionStorage.setItem(STARTED, '1'); } catch { /* not kept */ }
}

/** The reader shows the book `id`: a fresh start of the home screen app goes back into it. */
export function noteOpenBook(id) {
  try { localStorage.setItem(OPEN_BOOK, id); } catch { /* not kept */ }
  markStarted();
}

/** No book is open, or the one open can't be shown: a fresh start of the home screen app opens the library. */
export function forgetOpenBook() {
  try { localStorage.removeItem(OPEN_BOOK); } catch { /* nothing kept */ }
  markStarted();
}

// navigator.standalone is iOS's own; other browsers have the display mode, which is fullscreen on an e-ink
// reader (manifest-eink.webmanifest) and standalone elsewhere.
function standalone() {
  try { return navigator.standalone === true || matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: fullscreen)').matches; } catch { return false; }
}

/**
 * For the library as it loads: the address of the book to go back into, or null to stay. Either way the
 * note goes and this run of the app counts as started. The reader notes the book again once it shows, so
 * a reader that never gets that far is not opened again on every start, with no way out of it.
 */
export function resumeOnStart() {
  let openBook = null;
  try { openBook = localStorage.getItem(OPEN_BOOK); } catch { /* none */ }
  // Without sessionStorage a fresh start can't be told from a walk back to the library, so the library stays.
  let started = true;
  try { started = !!sessionStorage.getItem(STARTED); } catch { /* counts as started */ }
  const target = resumeTarget({ standalone: standalone(), started, openBook });
  forgetOpenBook();
  return target;
}
