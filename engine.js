/*
 * Calm Route engine: scores OSRM routes for complexity and picks one.
 * Pure functions, no DOM or network, so it runs in the browser and in Node.
 *
 * Complexity is made of three things:
 *   1. Turns: every point where you change direction or pick a branch.
 *   2. Road-type switches: going from highway to surface streets or back.
 *   3. Uncontrolled merges: joining moving traffic with no light or stop sign
 *      (on-ramps, lane merges, roundabout entries, yield-controlled turns,
 *      unsignalled T-junctions).
 */
(function (root) {
  'use strict';

  const M_PER_MI = 1609.344;

  const DEFAULTS = {
    minSavedMin: 10,       // the fastest route must save at least this many minutes...
    maxTurnsPerMile: 1,    // ...and have no more than this many turns per mile, or we pick the simpler route
    weights: { turn: 1, transition: 2, merge: 3 },
  };

  const TURN_TYPES = new Set([
    'turn', 'end of road', 'fork', 'on ramp', 'off ramp',
    'roundabout', 'rotary', 'roundabout turn',
  ]);
  const TURNING_MODIFIERS = new Set(['left', 'right', 'sharp left', 'sharp right', 'uturn']);
  const HWY_NAME = /\b(Interstate|Freeway|Expressway|Motorway|Turnpike|Thruway|Autobahn|Autoroute)\b/i;
  const HWY_REF = /(^|;\s*)I[- ]?\d/;

  /** True when the step counts as a turn. Going straight, or a road changing its name, does not count. */
  function isTurn(step) {
    const { type, modifier } = step.maneuver;
    if (TURN_TYPES.has(type)) return !(type === 'fork' && modifier === 'straight');
    if ((type === 'continue' || type === 'new name') && TURNING_MODIFIERS.has(modifier)) return true;
    return false;
  }

  /** True when the step runs on a motorway-class road or one of its ramps. */
  function isHighway(step) {
    const type = step.maneuver.type;
    if (type === 'on ramp' || type === 'off ramp') return true;
    const ix = step.intersections || [];
    if (ix.some((i) => (i.classes || []).includes('motorway'))) return true;
    return HWY_NAME.test(step.name || '') || HWY_REF.test(step.ref || '');
  }

  /**
   * Traffic control at a point: 'signal' | 'stop' | 'give_way' | null, or undefined when unknown.
   * `controls` is a list of {lat, lon, kind} from OpenStreetMap, or null if that data is unavailable.
   */
  function makeControlLookup(controls, radiusM = 30) {
    if (!controls) return null;
    const rank = { signal: 3, stop: 2, give_way: 1 };
    return function lookup([lon, lat]) {
      let best = null;
      const kx = Math.cos((lat * Math.PI) / 180) * 111320;
      for (const c of controls) {
        const dx = (c.lon - lon) * kx;
        const dy = (c.lat - lat) * 110540;
        if (dx * dx + dy * dy <= radiusM * radiusM && (!best || rank[c.kind] > rank[best])) best = c.kind;
      }
      return best;
    };
  }

  /** The kind of uncontrolled merge at this step, or null. */
  function mergeKind(step, control) {
    const type = step.maneuver.type;
    if (type === 'merge') return 'Lane merge';
    if (type === 'on ramp') return 'Highway on-ramp';
    if (type === 'roundabout' || type === 'rotary' || type === 'roundabout turn') return 'Roundabout entry';
    if (control === 'give_way' && isTurn(step)) return 'Yield-sign turn';
    if (control === null && type === 'end of road') return 'Unsignalled T-junction';
    return null;
  }

  function analyzeRoute(route, lookup, weights = DEFAULTS.weights) {
    const steps = route.legs.flatMap((l) => l.steps);
    let turns = 0, transitions = 0, merges = 0;
    let mode = null, lastOnRamp = -99;
    const events = steps.map((step, i) => {
      const type = step.maneuver.type;
      const control = lookup ? lookup(step.maneuver.location) : undefined;
      const tags = [];
      const turn = isTurn(step);
      if (turn) { turns++; tags.push('turn'); }

      // Short connector steps (<150 m) don't change the road type, so a brief
      // jog doesn't count as a switch. Ramps always count.
      const highway = isHighway(step);
      if (type !== 'arrive' && (step.distance >= 150 || type === 'on ramp' || type === 'off ramp')) {
        const m = highway ? 'H' : 'S';
        if (mode && m !== mode) { transitions++; tags.push(m === 'H' ? 'to-highway' : 'to-surface'); }
        mode = m;
      }

      let mk = mergeKind(step, control);
      // OSRM often reports an on-ramp and then the merge at its end. That is one merge, not two.
      if (mk === 'Lane merge' && i - lastOnRamp <= 2) mk = null;
      if (type === 'on ramp') lastOnRamp = i;
      if (mk) { merges++; tags.push('merge'); }

      return { index: i, step, turn, highway, control, mergeKind: mk, tags };
    });

    const miles = route.distance / M_PER_MI;
    const minutes = route.duration / 60;
    const turnsPerMile = turns / Math.max(miles, 0.1);
    const score = weights.turn * turns + weights.transition * transitions + weights.merge * merges;
    return { route, events, miles, minutes, turns, transitions, merges, turnsPerMile, score };
  }

  /** Drop routes that are essentially the same as one already in the list. */
  function dedupe(routes) {
    const out = [];
    for (const r of routes) {
      const dup = out.some((o) =>
        Math.abs(o.distance - r.distance) / Math.max(o.distance, 1) < 0.01 &&
        Math.abs(o.duration - r.duration) / Math.max(o.duration, 1) < 0.01);
      if (!dup) out.push(r);
    }
    return out;
  }

  /**
   * The decision rule.
   * Compare the fastest route with the least complex one. Pick the less complex route
   * if the fastest saves under `minSavedMin` minutes OR has more than `maxTurnsPerMile`
   * turns per mile. Otherwise the time savings are big enough, so pick the fastest.
   */
  function choose(analyses, opts = {}) {
    const o = { ...DEFAULTS, ...opts };
    const fastest = analyses.reduce((a, b) => (b.minutes < a.minutes ? b : a));
    const simplest = analyses.reduce((a, b) =>
      b.score < a.score || (b.score === a.score && b.minutes < a.minutes) ? b : a);

    const savedMin = simplest.minutes - fastest.minutes;
    const result = { fastest, simplest, savedMin, pick: null, basis: null, reasons: [] };

    if (fastest === simplest) {
      result.pick = fastest;
      result.basis = 'both';
      result.reasons.push('The fastest route is also the least complex.');
      return result;
    }

    if (savedMin < o.minSavedMin) {
      result.reasons.push(`The fastest route saves only ${savedMin.toFixed(1)} min, under the ${o.minSavedMin}-min threshold.`);
    }
    if (fastest.turnsPerMile > o.maxTurnsPerMile) {
      result.reasons.push(`The fastest route has ${fastest.turnsPerMile.toFixed(2)} turns per mile, over the limit of ${o.maxTurnsPerMile}.`);
    }

    if (result.reasons.length) {
      result.pick = simplest;
      result.basis = 'complexity';
    } else {
      result.pick = fastest;
      result.basis = 'speed';
      result.reasons.push(
        `The fastest route saves ${savedMin.toFixed(1)} min (at least ${o.minSavedMin}) and has ` +
        `${fastest.turnsPerMile.toFixed(2)} turns per mile (at most ${o.maxTurnsPerMile}), so it wins.`);
    }
    return result;
  }

  /** Plain-language instruction for one step. */
  function instruction(step) {
    const { type, modifier, exit } = step.maneuver;
    const road = step.name || step.ref || 'the road';
    const dir = modifier ? modifier.replace('uturn', 'U-turn') : '';
    switch (type) {
      case 'depart': return `Head out on ${road}`;
      case 'arrive': return 'Arrive at your destination';
      case 'merge': return `Merge ${dir} onto ${road}`;
      case 'on ramp': return `Take the ramp ${dir} onto ${road}`;
      case 'off ramp': return `Take the exit ${dir}${step.destinations ? ` toward ${step.destinations}` : ''}`;
      case 'fork': return `Keep ${dir} at the fork onto ${road}`;
      case 'end of road': return `At the end of the road, turn ${dir} onto ${road}`;
      case 'roundabout': case 'rotary':
        return `At the roundabout, take exit ${exit || ''} onto ${road}`.replace('exit  ', 'the exit ');
      case 'exit roundabout': case 'exit rotary': return `Leave the roundabout onto ${road}`;
      case 'new name': case 'continue':
        return TURNING_MODIFIERS.has(modifier) ? `Turn ${dir} to stay on ${road}` : `Continue on ${road}`;
      default: return `Turn ${dir} onto ${road}`.replace('  ', ' ');
    }
  }

  const api = { DEFAULTS, M_PER_MI, isTurn, isHighway, mergeKind, makeControlLookup, analyzeRoute, dedupe, choose, instruction };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.CalmEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
