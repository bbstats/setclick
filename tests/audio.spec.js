const { test, expect } = require("@playwright/test");
const { open, initAudio, spyClicks, clicks, gaps } = require("./helpers");

test.beforeEach(async ({ page }) => { await open(page); });

test("double-tapping START then STOP really stops (no leaked scheduler)", async ({ page }) => {
  await page.evaluate(() => { const b = document.querySelector("#playBtn"); b.click(); b.click(); });
  await page.waitForTimeout(500);
  await page.click("#playBtn");
  const t1 = await page.evaluate(() => nextT);
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => [state.playing, nextT])).toEqual([false, t1]);
});

test("holding Space toggles once, not on every key repeat", async ({ page }) => {
  const toggles = await page.evaluate(() => {
    let n = 0; const real = toggle; window.toggle = () => { n++; real(); };
    const key = (repeat) => window.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", repeat }));
    key(false); for (let i = 0; i < 5; i++) key(true);
    return n;
  });
  expect(toggles).toBe(1);
});

test("two fingers on + don't leave the tempo climbing after you let go", async ({ page }) => {
  const bpm = await page.evaluate(async () => {
    const el = document.querySelector("#plus");
    const fire = (type, pointerId) => el.dispatchEvent(new PointerEvent(type, { pointerId, button: 0, bubbles: true }));
    fire("pointerdown", 1); fire("pointerdown", 2);
    await new Promise((r) => setTimeout(r, 700));               // both held: repeating
    fire("pointerup", 2);
    return state.bpm;
  });
  await page.waitForTimeout(500);
  expect(await page.evaluate(() => state.bpm)).toBe(bpm);
});

test("nudging the tempo during the count-in doesn't cover the count", async ({ page }) => {
  await page.click("#playBtn");
  await page.waitForFunction(() => document.querySelector("#bpmNum").classList.contains("count"));
  const shown = await page.evaluate(() => { setBpm(100); return document.querySelector("#bpmNum").textContent; });
  expect(shown).not.toBe("100");
});

test("changing the sound mid-play keeps the beat even", async ({ page }) => {
  await page.evaluate(() => { state.countIn = 0; });
  await spyClicks(page);
  await page.click("#playBtn");
  await page.click("#settingsBtn");
  for (const snd of ["wood", "rim", "cowbell", "blip", "beep", "click", "stick"]) {
    await page.click(`.snd[data-snd=${snd}]`);
    await page.waitForTimeout(200);
  }
  const beat = 60 / 126;
  for (const g of gaps(await clicks(page))) expect(g).toBeCloseTo(beat, 2);
});

test("switching songs mid-play relaunches with a count-in; tempo nudges don't", async ({ page }) => {
  await page.evaluate(() => { state.countIn = 0; });
  await page.click("#playBtn");
  await page.waitForTimeout(300);
  const oldBus = await page.evaluate(() => { window.__bus = bus; return true; });
  await page.evaluate(() => loadSong(2));                     // Build My Life, count-in 1 bar
  expect(await page.evaluate(() => [state.bpm, phase, __bus !== bus])).toEqual([69, "count", true]);
  await page.evaluate(() => { phase = "run"; });              // pretend the count finished
  await page.evaluate(() => setBpm(state.bpm + 1));
  expect(await page.evaluate(() => phase)).toBe("run");
});

// NEXT starts the count on the next beat after the tap, or on the beat just gone if the tap
// came within its first quarter. These call nextSongAndGo(tp) with a tap time placed exactly
// against the scheduled grid.
const T126 = 60 / 126;
async function playSong1(page, setup = () => {}) {
  await page.evaluate(setup);
  await page.evaluate(() => { state.countIn = 0; state.set.songs[1].bpm = 80; });   // 126 -> 80
  await spyClicks(page);
  await spySpeech(page);
  await page.click("#playBtn");
  await page.waitForTimeout(1000);
}
// Wait (in the page) until cond(lastBeat, now) holds, then tap at when(lastBeat). Returns the beat.
const tapWhen = (page, cond, when) => page.evaluate(async ([cond, when]) => {
  const c = new Function("b", "now", "return " + cond), w = new Function("b", "return " + when);
  for (;;) {
    const now = ctx.currentTime;
    const b = pulseLog.find((t) => c(t, now));
    if (b !== undefined) { window.__bus = bus; nextSongAndGo(w(b)); return b; }
    await new Promise((r) => setTimeout(r, 1));
  }
}, [cond, when]);
const near = (list, t) => list.filter((c) => Math.abs(c.t - t) < 0.002);

// "Settle early": count gaps 1-2, 2-3, 3-4, 4-1 of a 4/4 count, in seconds. The tempo moves
// by ratio, 5/9 of the way on the first gap, 8/9 on the second, and is there from "3".
const settleGaps = (from, to) => [5 / 9, 8 / 9, 1, 1].map((f) => 60 / (from * Math.pow(to / from, f)));

// After the count's "1" at `one`: settles from 126 to 80, then the song at 80.
function expectRamp(list, one) {
  const i1 = list.findIndex((c) => Math.abs(c.t - one) < 0.002);
  const g = gaps(list), want = settleGaps(126, 80);
  for (const x of g.slice(0, i1)) expect(x).toBeCloseTo(T126, 3);   // old song steady to the very beat
  g.slice(i1, i1 + 4).forEach((x, i) => expect(x).toBeCloseTo(want[i], 3));
  for (const x of g.slice(i1 + 4, i1 + 7)) expect(x).toBeCloseTo(60 / 80, 3);
  expect(list[i1 + 4].kind).toBe(2);                                 // the song starts on an accented 1
}

test("NEXT tapped well before a beat: that beat is the count's 1, with no waiting for the bar", async ({ page }) => {
  await playSong1(page);
  const before = await page.evaluate(() => pulseLog.at(-1));
  // tap 60 ms before the next beat, which isn't scheduled yet: the old song plays on to it
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + " + T126 + " - 0.06");
  expect(b).toBeGreaterThanOrEqual(before);
  await page.waitForTimeout(3500);
  const one = b + T126, list = await clicks(page), voice = await spoken(page);
  expect(voice.slice(0, 4).map((v) => v.n)).toEqual([1, 2, 3, 4]);
  expect(voice[0].t).toBeCloseTo(one, 3);
  expect(near(list, one)).toEqual([{ t: expect.any(Number), kind: 2 }]);
  expectRamp(list, one);
  expect(await page.evaluate(() => __bus === bus)).toBe(true);       // nothing was cut
});

test("NEXT tapped just before a beat that's already scheduled: the old click there becomes the 1", async ({ page }) => {
  await playSong1(page, () => { state.set.songs[0].subdiv = 2; });   // eighths in song 1, none in song 2
  await page.evaluate(() => { state.subdiv = 2; });
  const b = await tapWhen(page, "b > now + 0.03", "b - 0.05");
  await page.waitForTimeout(3500);
  const list = await clicks(page), voice = await spoken(page);
  expect(voice[0]).toMatchObject({ n: 1 });
  expect(voice[0].t).toBeCloseTo(b, 3);
  expect(near(list, b)).toEqual([{ t: expect.any(Number), kind: 2 }]);   // one click there, not two
  const after = list.filter((c) => c.t > b + 0.002);
  expect(after[0].t - b).toBeGreaterThan(T126);                      // its eighth after it was taken back
  expect(voice.slice(0, 4).map((v) => v.n)).toEqual([1, 2, 3, 4]);
});

for (const [pct, wasOne] of [[17, true], [22, true], [30, false], [45, false]]) {
  test(`NEXT tapped ${pct}% of a beat after one: ${wasOne ? "that beat was the 1, the count carries on from 2" : "the next beat is the 1"}`, async ({ page }) => {
    await playSong1(page, () => { state.set.songs[0].subdiv = 2; });
    await page.evaluate(() => { state.subdiv = 2; });
    const b = await tapWhen(page, "b < now - 0.03 && b > now - 0.2", `b + ${pct / 100} * ${T126}`);
    await page.waitForTimeout(3500);
    const list = await clicks(page), voice = await spoken(page);
    const one = wasOne ? b : b + T126;
    expect(voice.slice(0, 4).map((v) => v.n)).toEqual(wasOne ? [2, 3, 4] : [1, 2, 3, 4]);   // no late "1"
    if (!wasOne) expect(voice[0].t).toBeCloseTo(one, 3);
    expect(near(list, one)).toHaveLength(1);
    const after = list.filter((c) => c.t > one + 0.002);
    expect(after[0].t).toBeCloseTo(voice[wasOne ? 0 : 1].t, 3);      // next click is the "2" (old eighth taken back)
    const g = [after[0].t - one, ...gaps(after.slice(0, 4))];       // 1-2, 2-3, 3-4, 4-song
    settleGaps(126, 80).forEach((x, i) => expect(g[i]).toBeCloseTo(x, 3));
    expect(after[3].kind).toBe(2);
  });
}

test("speeding up settles early too: 80 to 136", async ({ page }) => {
  await page.evaluate(() => { setBpm(80); });
  await playSong1(page, () => {});
  await page.evaluate(() => { state.set.songs[1].bpm = 136; });
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + 0.5 * (60 / 80)");
  await page.waitForTimeout(3000);
  const list = await clicks(page), one = b + 60 / 80;
  const i1 = list.findIndex((c) => Math.abs(c.t - one) < 0.002);
  const g = gaps(list);
  settleGaps(80, 136).forEach((x, i) => expect(g[i1 + i]).toBeCloseTo(x, 3));
});

test("6/8 in 2: the glide settles over the first dotted beat, so 2 to 1 is at the new tempo", async ({ page }) => {
  await page.evaluate(() => { setBpm(90); });
  await playSong1(page, () => {});
  await page.evaluate(() => { Object.assign(state.set.songs[1], { bpm: 60, meter: "6/8 in 2" }); });
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + 0.5 * (60 / 90)");
  await page.waitForTimeout(3500);
  const list = await clicks(page), voice = await spoken(page), one = b + 60 / 90;
  expect(voice.slice(0, 2).map((v) => v.n)).toEqual([1, 2]);
  expect(voice[0].t).toBeCloseTo(one, 3);
  const i1 = list.findIndex((c) => Math.abs(c.t - one) < 0.002), g = gaps(list);
  [5 / 9, 8 / 9, 1].forEach((f, i) =>                                // eighths under "1": settling
    expect(g[i1 + i]).toBeCloseTo(60 / (90 * Math.pow(60 / 90, f)) / 3, 3));
  const i2 = list.findIndex((c) => Math.abs(c.t - voice[1].t) < 0.002);
  expect(list[i2 + 3].t - list[i2].t).toBeCloseTo(1, 3);             // "2" to the song's 1: a dotted beat at 60
  expect(list[i2 + 3].kind).toBe(2);
});

// Coming from 6/8 in 2, the beat that matters is the dotted quarter: the 25% grace is a
// quarter of one, and the count's "1" never lands on an eighth in the middle of it.
for (const [pct, wasOne] of [[20, true], [40, false]]) {
  test(`from 6/8 in 2, NEXT ${pct}% of a dotted beat late: ${wasOne ? "that dotted beat was the 1" : "the 1 waits for the next dotted beat"}`, async ({ page }) => {
    await page.evaluate(() => {
      Object.assign(state.set.songs[0], { meter: "6/8 in 2", bpm: 60, countIn: 0 });
      Object.assign(state.set.songs[1], { meter: "4/4", bpm: 120, countIn: 1 });
      loadSong(0, { instant: true });
    });
    await spyClicks(page);
    await spySpeech(page);
    await page.click("#playBtn");
    await page.waitForTimeout(1500);
    const b = await tapWhen(page, "b < now - 0.02 && b > now - 0.3", `b + ${pct / 100}`);   // dotted beat: 1 s
    await page.waitForTimeout(4500);
    const list = await clicks(page), voice = await spoken(page), one = wasOne ? b : b + 1;
    expect(voice.slice(0, 4).map((v) => v.n)).toEqual(wasOne ? [2, 3, 4] : [1, 2, 3, 4]);
    if (!wasOne) {
      expect(voice[0].t).toBeCloseTo(one, 3);
      expect(list.filter((c) => c.t > b + 0.002 && c.t < one - 0.002).map((c) => +(c.t - b).toFixed(3)))
        .toEqual([0.333, 0.667]);                                    // its eighths play on up to the 1
    }
    const after = list.filter((c) => c.t > one + 0.002);
    const g = [after[0].t - one, ...gaps(after.slice(0, 4))];       // 1-2, 2-3, 3-4, 4-song
    settleGaps(60, 120).forEach((x, i) => expect(g[i]).toBeCloseTo(x, 3));   // dotted 60 -> quarter 120
    expect(after[3].kind).toBe(2);
  });
}

test("into plain 6/8: the count says 1 to 6 on the eighths and reaches the new tempo by 5", async ({ page }) => {
  await page.evaluate(() => { setBpm(120); });
  await playSong1(page, () => {});
  await page.evaluate(() => { Object.assign(state.set.songs[1], { bpm: 150, meter: "6/8" }); });
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + 0.5 * (60 / 120)");
  await page.waitForTimeout(4000);
  const list = await clicks(page), voice = await spoken(page), one = b + 0.5;
  expect(voice.slice(0, 6).map((v) => v.n)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(voice[0].t).toBeCloseTo(one, 3);
  const i1 = list.findIndex((c) => Math.abs(c.t - one) < 0.002), g = gaps(list);
  [1, 2, 3, 4, 5, 6].map((k) => 1 - Math.pow(1 - Math.min(1, k / 5), 2))   // settles over 5 gaps
    .forEach((f, i) => expect(g[i1 + i]).toBeCloseTo(60 / (120 * Math.pow(150 / 120, f)), 3));
  expect(list[i1 + 6].kind).toBe(2);                                 // the song's 1
});

test("NEXT twice before the count's 1: glides straight to the song after", async ({ page }) => {
  await playSong1(page);
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + " + T126 + " - 0.06");
  await page.evaluate(() => nextSongAndGo());                        // Build My Life, 69
  expect(await page.evaluate(() => [state.songIx, held && held.bpm])).toEqual([2, 126]);
  await page.waitForTimeout(4000);
  const voice = await spoken(page), list = await clicks(page);
  expect(voice.slice(0, 4).map((v) => v.n)).toEqual([1, 2, 3, 4]);
  expect(voice[0].t).toBeCloseTo(b + T126, 3);
  const i4 = list.findIndex((c) => Math.abs(c.t - voice[3].t) < 0.002);
  expect(list[i4 + 1].t - list[i4].t).toBeCloseTo(60 / 69, 3);
});

test("NEXT during a glide's count re-glides from the tempo last heard, without a cut", async ({ page }) => {
  await playSong1(page);
  await page.evaluate(() => nextSongAndGo());
  await page.waitForTimeout(700);                                    // inside the count
  expect(await page.evaluate(() => phase)).toBe("count");
  await tapWhen(page, "phase === 'count' && b === pulseLog.at(-1) && sub === 0", "b + 0.5 * (nextT - b)");
  await page.waitForTimeout(6500);
  expect(await page.evaluate(() => [state.songIx, __bus === bus, phase, held])).toEqual([2, true, "run", null]);
  const list = await clicks(page), g = gaps(list), voice = await spoken(page);
  for (const x of g) { expect(x).toBeGreaterThan(T126 - 0.002); expect(x).toBeLessThan(60 / 69 + 0.002); }   // no overshoot
  const one = voice.filter((v) => v.n === 1).at(-1).t;               // the new count's "1"
  const i = list.findIndex((c) => Math.abs(c.t - one) < 0.002);
  const heard = 60 / (list[i].t - list[i - 1].t);                     // the gap into it
  expect(60 / (list[i + 1].t - list[i].t)).toBeCloseTo(heard * Math.pow(69 / heard, 5 / 9), 1);   // settles from there
  for (const x of g.slice(-3)) expect(x).toBeCloseTo(60 / 69, 3);
});

test("NEXT with the next song's count-in off: it starts on the beat after the tap at its own tempo", async ({ page }) => {
  await playSong1(page, () => { state.set.songs[1].countIn = 0; });
  const b = await tapWhen(page, "b === pulseLog.at(-1)", "b + " + T126 + " - 0.06");
  await page.waitForTimeout(2000);
  const list = await clicks(page), one = b + T126;
  const i = list.findIndex((c) => Math.abs(c.t - one) < 0.002);
  expect(list[i].kind).toBe(2);
  for (const x of gaps(list.slice(0, i + 1))) expect(x).toBeCloseTo(T126, 3);
  for (const x of gaps(list.slice(i, i + 4))) expect(x).toBeCloseTo(60 / 80, 3);
});

test("a real tap on NEXT while playing acts on the touch and advances exactly one song", async ({ page }) => {
  await playSong1(page);
  await page.click("#nextBtn");
  expect(await page.evaluate(() => state.songIx)).toBe(1);
  await page.waitForTimeout(800);
  expect(await page.evaluate(() => [state.songIx, held === null])).toEqual([1, true]);
  expect((await spoken(page)).length).toBeGreaterThan(0);
});

test("NEXT onto the last song (which disables it) doesn't swallow the next NEXT after a stop", async ({ page }) => {
  await page.evaluate(() => loadSong(1));
  await page.click("#playBtn");
  await page.waitForTimeout(400);
  await page.click("#nextBtn");                                 // to song 3: NEXT disables before its click
  expect(await page.evaluate(() => [state.songIx, document.querySelector("#nextBtn").disabled])).toEqual([2, true]);
  await page.click("#playBtn");                                 // stop
  await page.evaluate(() => loadSong(0));
  await page.click("#nextBtn");
  await page.waitForFunction(() => state.playing);
  expect(await page.evaluate(() => state.songIx)).toBe(1);
});

test("NEXT while stopped loads the next song and starts it with its count-in", async ({ page }) => {
  await page.click("#nextBtn");
  await page.waitForFunction(() => state.playing);
  expect(await page.evaluate(() => [state.songIx, phase])).toEqual([1, "count"]);
});

test("STOP cuts clicks that were already queued", async ({ page }) => {
  await page.click("#playBtn");
  await page.waitForTimeout(300);
  await page.evaluate(() => { window.__bus = bus; });
  await page.click("#playBtn");
  expect(await page.evaluate(() => __bus !== bus)).toBe(true);
});

// Record what the count-in voice says and when, like spyClicks.
const spySpeech = (page) => page.evaluate(() => {
  window.__spoken = [];
  const real = speakAt;
  window.speakAt = (t, n, ...rest) => { __spoken.push({ t, n }); real(t, n, ...rest); };
  const cancel = cancelFrom;
  window.cancelFrom = (t) => { __spoken = __spoken.filter((v) => v.t < t - 0.001); cancel(t); };
});
const spoken = (page) => page.evaluate(() => __spoken);

test("6/8 in 2: BPM counts dotted quarters and the count-in speaks the pulses", async ({ page }) => {
  await page.evaluate(() => setBpm(68));
  await page.selectOption("#sigSel", "6/8 in 2");
  await spyClicks(page);
  await spySpeech(page);
  await page.click("#playBtn");
  await page.waitForTimeout(2600);
  const voice = (await spoken(page)).slice(0, 2);
  expect(voice.map((v) => v.n)).toEqual([1, 2]);                // "1 … 2"
  expect(voice[1].t - voice[0].t).toBeCloseTo(60 / 68, 2);
  const list = await clicks(page);
  expect(list[0].t).toBeCloseTo(voice[0].t, 3);
  for (const g of gaps(list.slice(0, 12))) expect(g).toBeCloseTo(60 / 68 / 3, 2);   // count bar clicks every eighth, like the song
});

test("the count-in plays the song's own click, even on beats the count skips", async ({ page }) => {
  await page.evaluate(() => {                                   // 2-bar count: "1 … 2 … 1 2 3 4"
    setBpm(240); state.countIn = 2; state.subdiv = 2; state.accents = [2, 1, 0, 1];   // eighths, beat 3 muted
  });
  await spyClicks(page);
  await spySpeech(page);
  await page.click("#playBtn");
  await page.waitForTimeout(3800);                              // 2 count bars + a song bar
  const list = await clicks(page), bar = 1, t0 = list[0].t;     // 4/4 at 240: a bar a second
  const inBar = (i) => list.filter((c) => c.t >= t0 + i * bar - 0.01 && c.t < t0 + (i + 1) * bar - 0.01)
    .map((c) => [+((c.t - t0 - i * bar) / (bar / 8)).toFixed(1), c.kind]);   // [eighth in the bar, kind]
  const song = inBar(2);
  expect(song).toEqual([[0, 2], [1, 0], [2, 1], [3, 0], [5, 0], [6, 1], [7, 0]]);
  expect(inBar(0)).toEqual(song);                               // "1 … 2" bar
  expect(inBar(1)).toEqual(song);                               // "1 2 3 4" bar
  const voice = (await spoken(page)).map((v) => [v.n, +((v.t - t0) / (bar / 4)).toFixed(1)]);
  expect(voice).toEqual([[1, 0], [2, 2], [1, 4], [2, 5], [3, 6], [4, 7]]);   // [number, beat]
});

// Gain of the first node clickAt creates (its output), and which stick sample it used.
async function probe(page) {
  return page.evaluate(() => {
    const out = {};
    for (const kind of [2, 1, 0]) {
      let gain = null, buf = null;
      const cg = ctx.createGain.bind(ctx), cb = ctx.createBufferSource.bind(ctx);
      ctx.createGain = () => { const g = cg(); gain = gain || g; return g; };
      ctx.createBufferSource = () => {
        const b = cb();
        return new Proxy(b, {
          set(t, k, v) { if (k === "buffer") buf = v; t[k] = v; return true; },
          get(t, k) { const v = t[k]; return typeof v === "function" ? v.bind(t) : v; },
        });
      };
      clickAt(ctx.currentTime + 1, kind);
      ctx.createGain = cg; ctx.createBufferSource = cb;
      const name = Object.keys(stickBufs).find((k) => stickBufs[k] === buf);
      out[["sub", "weak", "accent"][kind]] = [+(gain.gain.value / 1.2).toFixed(2), name];
    }
    return out;
  });
}

test("weak-beat volume and accent pitch", async ({ page }) => {
  await initAudio(page);
  await page.evaluate(() => { state.sound = "stick"; });
  expect(await probe(page)).toEqual({ accent: [1, "n"], weak: [1, "n"], sub: [0.56, "n"] });   // 100% by default
  await page.click("#weakChip");
  expect(await probe(page)).toEqual({ accent: [1, "n"], weak: [0.5, "n"], sub: [0.28, "n"] });
  await page.evaluate(() => { state.accentPitch = true; });
  expect(await probe(page)).toEqual({ accent: [1, "a"], weak: [0.5, "n"], sub: [0.28, "s"] });
});

test("every synth sound is audible and doesn't clip", async ({ page }) => {
  const peaks = await page.evaluate(async () => {
    const out = {};
    for (const snd of ["wood", "rim", "cowbell", "blip", "beep", "click"]) {
      const off = new OfflineAudioContext(1, 22050, 44100);
      const saved = [ctx, clickBus, noiseBuf];
      ctx = off; clickBus = off.createGain(); clickBus.connect(off.destination); noiseBuf = null;
      state.sound = snd;
      clickAt(0.01, 2);
      const d = (await off.startRendering()).getChannelData(0);
      out[snd] = d.reduce((m, x) => Math.max(m, Math.abs(x)), 0);
      [ctx, clickBus, noiseBuf] = saved;
    }
    return out;
  });
  for (const [snd, peak] of Object.entries(peaks)) {
    expect(peak, snd).toBeGreaterThan(0.3);
    expect(peak, snd).toBeLessThanOrEqual(1);
  }
});

test("click and voice have their own volume and mute, and both volumes survive a reload", async ({ page }) => {
  await initAudio(page);
  const levels = () => page.evaluate(() => new Promise((ok) =>
    setTimeout(() => ok([+clickBus.gain.value.toFixed(2), +voiceBus.gain.value.toFixed(2)]), 150)));
  expect(await levels()).toEqual([0.8, 0.8]);
  await page.fill("#voiceSlider", "40");
  await page.fill("#volSlider", "60");
  expect(await levels()).toEqual([0.6, 0.4]);
  await page.click("#voiceMuteBtn");
  expect(await levels()).toEqual([0.6, 0]);
  expect(await page.textContent("#voicePct")).toBe("Muted");
  await page.click("#muteBtn");
  await page.click("#voiceMuteBtn");
  expect(await levels()).toEqual([0, 0.4]);
  await page.evaluate(() => persistSettings());
  await page.reload();
  await open(page);
  expect(await page.evaluate(() => [state.vol, state.voiceVol, state.muted, state.voiceMuted])).toEqual([0.6, 0.4, false, false]);
});

test("the voice starts at the old single volume for settings saved before the voice knob", async ({ page }) => {
  await page.addInitScript(() =>      // before the app loads: a reload saves the current settings on the way out
    localStorage.setItem("setclick:settings", JSON.stringify({ sound: "click", vol: 0.5 })));
  await page.reload();
  await open(page);
  expect(await page.evaluate(() => [state.vol, state.voiceVol])).toEqual([0.5, 0.5]);
});

test("Output: Left/Right only put the click on one side at full level; Both matches it on each", async ({ page }) => {
  await page.evaluate(() => {                                   // keep hold of what feeds the speakers
    const real = AudioContext.prototype.createChannelMerger;
    AudioContext.prototype.createChannelMerger = function (n) { return (window.__out = real.call(this, n)); };
  });
  await initAudio(page);
  await page.evaluate(() => { state.sound = "beep"; });         // a pure tone: same peak every time
  const peaks = (output) => page.evaluate(async (output) => {
    state.output = output; applyOutput();
    const split = ctx.createChannelSplitter(2);
    __out.connect(split);
    const meters = [0, 1].map((ch) => { const a = ctx.createAnalyser(); split.connect(a, ch); return a; });
    const buf = new Float32Array(meters[0].fftSize), peak = [0, 0];
    await new Promise((r) => setTimeout(r, 60));                 // let the side gains settle
    clickAt(ctx.currentTime + 0.02, 2);
    for (const end = performance.now() + 300; performance.now() < end; await new Promise((r) => setTimeout(r, 10)))
      meters.forEach((a, ch) => { a.getFloatTimeDomainData(buf); for (const x of buf) peak[ch] = Math.max(peak[ch], Math.abs(x)); });
    __out.disconnect(split);
    return peak;
  }, output);
  const [left, both, right] = [await peaks("left"), await peaks("both"), await peaks("right")];
  expect(left[0]).toBeGreaterThan(0.2);
  expect(left[1]).toBeLessThan(0.001);
  expect(right[0]).toBeLessThan(0.001);
  expect(right[1]).toBeCloseTo(left[0], 2);
  expect(both[0]).toBeCloseTo(left[0], 2);                       // no quieter than one side alone
  expect(both[1]).toBeCloseTo(left[0], 2);
});

test("the Output choice survives a reload", async ({ page }) => {
  await page.click("#settingsBtn");
  await page.click('.out[data-out="left"]');
  await expect(page.locator('.out[data-out="left"]')).toHaveClass(/\bon\b/);
  await page.reload();
  await open(page);
  expect(await page.evaluate(() => state.output)).toBe("left");
  await expect(page.locator('.out[data-out="left"]')).toHaveClass(/\bon\b/);
});
