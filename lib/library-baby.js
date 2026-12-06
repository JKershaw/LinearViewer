// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * The Manchester Baby in the Library: one emulator, run twice.
 *
 * A Library document can show a program for the Baby (the 1948 Small-Scale
 * Experimental Machine) with a fenced block whose language is `baby`:
 *
 *     ```baby
 *     fantastically-busy/life-on-the-baby.json
 *     The caption, in markdown.
 *     ```
 *
 * The first line names a JSON file under the figures root holding the
 * program's 32 store words (and how to label them); the rest is the caption.
 * At catalog build the renderer runs the program with `runBaby` and draws the
 * store as it stands when the machine stops, so the page reads without
 * script. On the page, `BABY_SCRIPT` runs the same `runBaby` from the same
 * words at the Baby's speed and animates the store until it stops again.
 *
 * `BABY_SCRIPT` is the one inline script the Library allows besides the theme
 * pre-paint (John, 30 November 2026). It is fixed, pinned by its hash in
 * LIBRARY_CSP (routes/library.js), and emitted only on a page that holds a
 * Baby figure (lib/render-library.js). Documents still cannot carry script:
 * raw HTML stays escaped, and the figure markup below is built here from data.
 */

import { existsSync, readFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { escapeHtml } from './utils/html.js';
import { scriptBodyHash } from './components/page.js';

/**
 * Run a program on the Baby until it stops. The store is 32 words of 32 bits,
 * bit 0 shown leftmost; an instruction's line number is bits 0-4 and its
 * function bits 13-15. CI is incremented before each fetch, as on the machine.
 * Pure, and written plainly because its source is also the page's emulator.
 *
 * @param {number[]} words - the 32 store words
 * @param {(n: number, ci: number, store: number[]) => void} [onStep] - after each instruction
 * @returns {{store: number[], ci: number, instructions: number, a: number}}
 */
export function runBaby(words, onStep) {
  var s = words.map(function (w) { return w >>> 0; });
  var a = 0;
  var ci = 0;
  var n = 0;
  for (;;) {
    if (n > 1000000) throw new Error('the program did not stop within a million instructions');
    ci = (ci + 1) & 31;
    var w = s[ci];
    var line = w & 31;
    var f = (w >>> 13) & 7;
    n += 1;
    if (f === 0) ci = s[line] & 31;                       // JMP: CI = S
    else if (f === 1) ci = (ci + s[line]) & 31;           // JRP: CI = CI + S
    else if (f === 2) a = (-s[line]) >>> 0;               // LDN: A = -S
    else if (f === 3) s[line] = a;                        // STO: S = A
    else if (f === 4 || f === 5) a = (a - s[line]) >>> 0; // SUB: A = A - S
    else if (f === 6) { if (a & 0x80000000) ci = (ci + 1) & 31; } // CMP: skip if A < 0
    else return { store: s, ci: ci, instructions: n, a: a }; // STP
    if (onStep) onStep(n, ci, s);
  }
}

const CELL = 9;
const LABEL_WIDTH = 215;
const VIEW = { x: -22, y: -6, w: 32 * CELL + LABEL_WIDTH, h: 32 * CELL + 12 };

/**
 * The page's emulator. `runBaby` is embedded from its own source, so the page
 * and the server cannot drift. It replays the run at 1.44 ms an instruction
 * (the Baby's speed), drawing every tenth instruction on a canvas laid over
 * the static store, and leaves the static store showing at the end.
 */
export const BABY_SCRIPT = `(function () {
  var runBaby = ${runBaby.toString()};
  var CELL = ${CELL}, VB_X = ${VIEW.x}, VB_Y = ${VIEW.y}, VB_W = ${VIEW.w}, VB_H = ${VIEW.h};
  var STEP = 10, MS_PER_INSTRUCTION = 1.44;
  var figures = document.querySelectorAll('figure.library-baby');
  for (var i = 0; i < figures.length; i++) setUp(figures[i]);

  function setUp(fig) {
    var words = fig.getAttribute('data-store').split(',').map(Number);
    var hi = fig.getAttribute('data-highlight').split(',').map(Number);
    var tube = fig.querySelector('.library-baby__tube');
    var svg = tube.querySelector('svg');
    var cells = svg.querySelector('.library-baby__cells');
    var btn = fig.querySelector('.library-baby__run');
    var status = fig.querySelector('.library-baby__status');
    var frames = [[0, 0, words.slice()]];
    var end = runBaby(words, function (n, ci, s) { if (n % STEP === 0) frames.push([n, ci, s.slice()]); });
    frames.push([end.instructions, end.ci, end.store.slice()]);
    var canvas = document.createElement('canvas');
    canvas.className = 'library-baby__canvas';
    canvas.hidden = true;
    canvas.setAttribute('aria-hidden', 'true');
    tube.appendChild(canvas);
    var ctx = canvas.getContext('2d');
    var playing = false, raf = 0;

    function colours() {
      var cs = getComputedStyle(fig);
      return {
        dim: cs.getPropertyValue('--baby-dim').trim(),
        ink: cs.getPropertyValue('--baby-ink').trim(),
        hi: cs.getPropertyValue('--baby-hi').trim(),
        stop: cs.getPropertyValue('--baby-stop').trim()
      };
    }

    function size() {
      var r = svg.getBoundingClientRect();
      var tr = tube.getBoundingClientRect();
      var dpr = window.devicePixelRatio || 1;
      canvas.style.left = (r.left - tr.left - tube.clientLeft) + 'px';
      canvas.style.top = (r.top - tr.top - tube.clientTop) + 'px';
      canvas.style.width = r.width + 'px';
      canvas.style.height = r.height + 'px';
      canvas.width = Math.round(r.width * dpr);
      canvas.height = Math.round(r.height * dpr);
      var k = (r.width / VB_W) * dpr;
      ctx.setTransform(k, 0, 0, k, -VB_X * k, -VB_Y * k);
    }

    function draw(frame, done) {
      var c = colours();
      ctx.clearRect(VB_X, VB_Y, VB_W, VB_H);
      var ci = frame[1];
      for (var r = 0; r < 32; r++) {
        var w = frame[2][r] >>> 0;
        var y = r * CELL + CELL / 2;
        var row = (done && r === end.ci) ? c.stop : (r === ci && !done ? c.hi : (r >= hi[0] && r <= hi[1] ? c.hi : c.ink));
        for (var b = 0; b < 32; b++) {
          var x = b * CELL;
          ctx.beginPath();
          if ((w >>> b) & 1) {
            ctx.fillStyle = row;
            if (ctx.roundRect) ctx.roundRect(x + 1.2, y - 1.1, CELL - 2.4, 2.2, 1.1); else ctx.rect(x + 1.2, y - 1.1, CELL - 2.4, 2.2);
          } else {
            ctx.fillStyle = (r === ci && !done) ? c.ink : c.dim;
            ctx.arc(x + CELL / 2, y, 0.95, 0, Math.PI * 2);
          }
          ctx.fill();
        }
      }
    }

    function stop(finished) {
      playing = false;
      cancelAnimationFrame(raf);
      canvas.hidden = true;
      cells.style.visibility = '';
      btn.disabled = false;
      btn.textContent = 'Run it again';
      if (finished) status.textContent = 'Stopped at line ' + end.ci + ', after ' + end.instructions.toLocaleString('en-GB') + ' instructions.';
    }

    function play() {
      if (playing) return;
      playing = true;
      btn.disabled = true;
      btn.textContent = 'Running';
      status.textContent = 'Running at the Baby\\u2019s speed, about 700 instructions a second.';
      canvas.hidden = false;
      size();
      cells.style.visibility = 'hidden';
      var t0 = performance.now();
      function tick(now) {
        var k = Math.floor((now - t0) / (MS_PER_INSTRUCTION * STEP));
        if (k >= frames.length - 1) { draw(frames[frames.length - 1], true); stop(true); return; }
        draw(frames[k], false);
        raf = requestAnimationFrame(tick);
      }
      raf = requestAnimationFrame(tick);
    }

    btn.hidden = false;
    btn.addEventListener('click', play);
    window.addEventListener('resize', function () { if (playing) size(); });
  }
})();`;

/** The CSP hash of {@link BABY_SCRIPT}, for LIBRARY_CSP. */
export function babyScriptHash() {
  return scriptBodyHash(BABY_SCRIPT);
}

/**
 * Read a Baby program file from under the figures root. Returns null when the
 * path escapes the root, the file is missing, or it is not a valid program.
 *
 * @param {string} figuresRoot
 * @param {string} rel - path under the figures root
 */
export function readBabyProgram(figuresRoot, rel) {
  const abs = resolve(figuresRoot, rel);
  const inside = relative(figuresRoot, abs);
  if (!inside || inside.startsWith('..') || !existsSync(abs)) return null;
  let data;
  try { data = JSON.parse(readFileSync(abs, 'utf8')); } catch { return null; }
  if (!Array.isArray(data.store) || data.store.length !== 32 || !data.store.every(Number.isInteger)) return null;
  return data;
}

/**
 * The figure for a Baby program: the store as it stands when the program
 * stops, drawn as the monitor tube showed it (a dot for each 0, a dash for
 * each 1), with labelled line ranges, a Run button the page script reveals,
 * and the caption.
 *
 * @param {{store: number[], title?: string, highlight?: number[], labels?: Array<[number, number, string]>}} program
 * @param {string} captionHtml - the caption, already rendered and safe
 */
export function renderBabyFigure(program, captionHtml) {
  const end = runBaby(program.store);
  const highlight = Array.isArray(program.highlight) && program.highlight.length === 2 ? program.highlight : [-1, -1];
  const rows = [];
  for (let r = 0; r < 32; r++) {
    const w = end.store[r] >>> 0;
    const y = r * CELL + CELL / 2;
    const cls = r === end.ci ? 'library-baby__row--stop' : (r >= highlight[0] && r <= highlight[1] ? 'library-baby__row--hi' : '');
    let row = `<g${cls ? ` class="${cls}"` : ''}>`;
    for (let b = 0; b < 32; b++) {
      const x = b * CELL;
      row += (w >>> b) & 1
        ? `<rect x="${(x + 1.2).toFixed(1)}" y="${(y - 1.1).toFixed(1)}" width="${CELL - 2.4}" height="2.2" rx="1.1"/>`
        : `<circle cx="${(x + CELL / 2).toFixed(1)}" cy="${y.toFixed(1)}" r="0.95"/>`;
    }
    rows.push(`${row}</g>`);
  }
  const numbers = [];
  for (let r = 0; r < 32; r += 4) {
    numbers.push(`<text class="library-baby__n" x="-6" y="${(r * CELL + CELL / 2 + 3).toFixed(1)}">${r}</text>`);
  }
  const labels = (program.labels || []).map(([from, to, text]) => {
    const ya = from * CELL + 1;
    const yb = (to + 1) * CELL - 1;
    return `<path class="library-baby__bracket" d="M${32 * CELL + 6},${ya} h4 V${yb} h-4"/>`
      + `<text x="${32 * CELL + 16}" y="${((ya + yb) / 2 + 3.5).toFixed(1)}">${escapeHtml(String(text))}</text>`;
  }).join('');
  const aria = `The Baby's 32 store lines when the program stops, at line ${end.ci} after ${end.instructions.toLocaleString('en-GB')} instructions.`;
  const title = program.title ? `<p class="library-baby__title">${escapeHtml(String(program.title))}</p>` : '';
  return `<figure class="library-baby" data-store="${program.store.map(w => w >>> 0).join(',')}" data-highlight="${highlight.join(',')}">`
    + title
    + `<div class="library-baby__tube"><svg viewBox="${VIEW.x} ${VIEW.y} ${VIEW.w} ${VIEW.h}" role="img" aria-label="${escapeHtml(aria)}">`
    + `<g class="library-baby__cells">${rows.join('')}</g>${numbers.join('')}<g class="library-baby__labels">${labels}</g></svg></div>`
    + `<p class="library-baby__controls"><button type="button" class="library-baby__run" hidden>Run the program</button>`
    + `<span class="library-baby__status" aria-live="polite"></span></p>`
    + (captionHtml ? `<figcaption>${captionHtml}</figcaption>` : '')
    + '</figure>';
}
