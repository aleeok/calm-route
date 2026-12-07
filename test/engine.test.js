const assert = require('assert');
const E = require('../engine.js');

const step = (type, modifier, distance, opts = {}) => ({
  maneuver: { type, modifier, location: opts.loc || [0, 0] },
  distance, name: opts.name || 'Road', ref: opts.ref,
  intersections: [{ classes: opts.hwy ? ['motorway'] : [] }],
});
const route = (minutes, miles, steps) => ({ duration: minutes * 60, distance: miles * E.M_PER_MI, legs: [{ steps }] });

// Fastest: 20 min, 10 mi, highway hop with on-ramp+merge (counted once), 3 street turns
const fast = route(20, 10, [
  step('depart', undefined, 400),
  step('turn', 'left', 300),
  step('on ramp', 'right', 400),
  step('merge', 'slight left', 12000, { hwy: true }),
  step('off ramp', 'right', 300),
  step('turn', 'right', 800),
  step('turn', 'left', 500),
  step('arrive', undefined, 0),
]);
// Simple: 26 min, 9 mi, surface streets only, 1 turn
const simple = route(26, 9, [
  step('depart', undefined, 6000),
  step('turn', 'right', 8000),
  step('new name', 'straight', 400),
  step('arrive', undefined, 0),
]);

const a = E.analyzeRoute(fast, null), b = E.analyzeRoute(simple, null);
console.log('fast', { turns: a.turns, transitions: a.transitions, merges: a.merges, score: a.score });
console.log('simple', { turns: b.turns, transitions: b.transitions, merges: b.merges, score: b.score });
assert.strictEqual(a.turns, 5);           // left, on ramp, off ramp, right, left
assert.strictEqual(a.transitions, 2);     // surface->hwy, hwy->surface
assert.strictEqual(a.merges, 1);          // on ramp + merge = one
assert.strictEqual(b.turns, 1);
assert.strictEqual(b.transitions, 0);

// Saves 6 min (<10) -> complexity wins
let d = E.choose([a, b]);
assert.strictEqual(d.pick, b); assert.strictEqual(d.basis, 'complexity');
console.log('rule 1:', d.reasons);

// Same routes but simple one is 45 min -> fastest saves 25 min, 0.5 turns/mi -> speed wins
const b2 = E.analyzeRoute(route(45, 9, simple.legs[0].steps), null);
d = E.choose([a, b2]);
assert.strictEqual(d.pick, a); assert.strictEqual(d.basis, 'speed');
console.log('rule 2:', d.reasons);

// Big time savings but > 1 turn/mile -> complexity wins anyway
const twisty = route(20, 3, [step('depart', undefined, 200), ...Array.from({ length: 6 }, (_, i) => step('turn', i % 2 ? 'left' : 'right', 400)), step('arrive', undefined, 0)]);
const t = E.analyzeRoute(twisty, null);
const slow = E.analyzeRoute(route(40, 4, simple.legs[0].steps), null);
d = E.choose([t, slow]);
assert.strictEqual(d.pick, slow); assert.strictEqual(d.reasons.length, 1);
console.log('rule 3:', d.reasons);

// Control lookup: give_way at a turn => uncontrolled merge; signal => not
const lk = E.makeControlLookup([{ lat: 0, lon: 0.0001, kind: 'give_way' }, { lat: 1, lon: 1, kind: 'signal' }]);
const r = E.analyzeRoute(route(5, 1, [step('depart', undefined, 300), step('turn', 'left', 300, { loc: [0, 0] }), step('end of road', 'right', 300, { loc: [1, 1] }), step('arrive', undefined, 0, { loc: [5, 5] })]), lk);
assert.strictEqual(r.merges, 1);
assert.strictEqual(r.events[2].control, 'signal');
console.log('instructions:', r.events.map((e) => E.instruction(e.step)));
console.log('ALL PASS');
