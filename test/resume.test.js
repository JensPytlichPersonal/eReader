import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { forgetOpenBook, noteOpenBook, resumeOnStart, resumeTarget } from '../public/js/resume.js';

const ID = '0123456789abcdef';

test('a fresh start of the home screen app goes back into the book that was open', () => {
  assert.equal(resumeTarget({ standalone: true, started: false, openBook: ID }), `/read/${ID}`);
});

test('the library stays in a browser tab, later in the same run, and without a book noted', () => {
  assert.equal(resumeTarget({ standalone: false, started: false, openBook: ID }), null, 'a browser tab');
  assert.equal(resumeTarget({ standalone: true, started: true, openBook: ID }), null, 'back from a book');
  assert.equal(resumeTarget({ standalone: false, started: true, openBook: ID }), null);
  assert.equal(resumeTarget({ standalone: true, started: false, openBook: null }), null, 'no book noted');
  assert.equal(resumeTarget({ standalone: true, started: false, openBook: '' }), null);
  assert.equal(resumeTarget({ standalone: 'yes', started: false, openBook: ID }), null, 'only true is standalone');
});

test('only a book id becomes an address', () => {
  const damaged = ['0123456789ABCDEF', '0123456789abcde', '0123456789abcdef0', '0123456789abcdeg', `${ID}\n`, ` ${ID}`,
    `${ID}/../../settings`, '../settings', '//example.com', 'javascript:alert(1)', 1234567890123456, {}, undefined];
  for (const openBook of damaged) assert.equal(resumeTarget({ standalone: true, started: false, openBook }), null, String(openBook));
});

// Stand-ins for the browser's storage and display mode, so the helpers run as they do on a page.
function storage() {
  const items = new Map();
  return {
    getItem: (key) => (items.has(key) ? items.get(key) : null),
    setItem: (key, value) => { items.set(key, String(value)); },
    removeItem: (key) => { items.delete(key); },
  };
}
const blocked = {
  getItem() { throw new Error('blocked'); },
  setItem() { throw new Error('blocked'); },
  removeItem() { throw new Error('blocked'); },
};

const GLOBALS = ['localStorage', 'sessionStorage', 'matchMedia', 'navigator'];
const before = Object.fromEntries(GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
const put = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
after(() => {
  for (const name of GLOBALS) {
    if (before[name]) Object.defineProperty(globalThis, name, before[name]);
    else delete globalThis[name];
  }
});

/** A page in a browser: running as a home screen app or not, with this device's storage. */
function page({ local = storage(), session = storage(), standalone = true, ios = false, mode = 'standalone' } = {}) {
  put('localStorage', local);
  put('sessionStorage', session);
  put('matchMedia', (query) => ({ matches: standalone && !ios && query === `(display-mode: ${mode})` }));
  put('navigator', ios ? { standalone } : {});
  return { local, session };
}

test('the home screen app goes back into the book once per run, and stays at the library after it', () => {
  const { local } = page();
  noteOpenBook(ID);
  assert.equal(local.getItem('ereader.open-book'), ID);

  // iOS ended the app: the next start has the same localStorage and an empty sessionStorage.
  page({ local });
  assert.equal(resumeOnStart(), `/read/${ID}`);
  assert.equal(local.getItem('ereader.open-book'), null, 'the note goes until the reader shows the book');
  // The reader never showed the book and the app was ended again: the next start stays at the library.
  page({ local });
  assert.equal(resumeOnStart(), null);

  noteOpenBook(ID);
  page({ local });
  assert.equal(resumeOnStart(), `/read/${ID}`);
  noteOpenBook(ID);
  // Back from the book to the library, in the same run.
  assert.equal(resumeOnStart(), null);
  assert.equal(local.getItem('ereader.open-book'), null, 'no book is open at the library');

  page({ local });
  assert.equal(resumeOnStart(), null, 'the app was last at the library');
});

test('on iOS a home screen app is known by navigator.standalone', () => {
  const { local } = page({ ios: true });
  noteOpenBook(ID);
  page({ local, ios: true });
  assert.equal(resumeOnStart(), `/read/${ID}`);
});

test('on an e-ink reader the home screen app runs full screen, and goes back into the book too', () => {
  const { local } = page({ mode: 'fullscreen' });
  noteOpenBook(ID);
  page({ local, mode: 'fullscreen' });
  assert.equal(resumeOnStart(), `/read/${ID}`);
});

test('a page with no book open, or a book that cannot be shown, starts the next run at the library', () => {
  const { local, session } = page();
  noteOpenBook(ID);
  forgetOpenBook();
  assert.equal(local.getItem('ereader.open-book'), null);
  assert.equal(session.getItem('ereader.started'), '1', 'the run counts as started');
  page({ local });
  assert.equal(resumeOnStart(), null);
});

test('a browser tab opens the library, and a damaged note never becomes an address', () => {
  const { local } = page({ standalone: false });
  noteOpenBook(ID);
  page({ local, standalone: false });
  assert.equal(resumeOnStart(), null);
  assert.equal(local.getItem('ereader.open-book'), null);

  local.setItem('ereader.open-book', '../settings');
  page({ local });
  assert.equal(resumeOnStart(), null);
  assert.equal(local.getItem('ereader.open-book'), null, 'the damaged note goes');
});

test('storage that throws leaves the app at the library', () => {
  page({ local: blocked, session: blocked });
  assert.doesNotThrow(() => { noteOpenBook(ID); forgetOpenBook(); });
  assert.equal(resumeOnStart(), null);

  // A book noted, but no sessionStorage to tell a fresh start by: the library stays, so it can never loop.
  const local = storage();
  local.setItem('ereader.open-book', ID);
  page({ local, session: blocked });
  assert.equal(resumeOnStart(), null);

  // Not a browser at all: no storage, no matchMedia.
  for (const name of ['localStorage', 'sessionStorage', 'matchMedia']) delete globalThis[name];
  put('navigator', {});
  assert.doesNotThrow(() => { noteOpenBook(ID); forgetOpenBook(); });
  assert.equal(resumeOnStart(), null);
});
