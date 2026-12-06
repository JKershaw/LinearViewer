// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Ship Page — Client-side layout and interaction.
 *
 * Reads __SHIP_DATA__, computes positions via the same primitives as
 * lib/ship-layout.js (inlined here so the page has no build step), and renders
 * cards absolutely-positioned around the central ship rectangle.
 *
 * Popover behaviour copied from swim.js; card markup matches swim's .swim-box.
 */

(function () {
  // The terminal set lives in public/common.js (loaded first), the one browser home.
  var isTerminalState = window.isTerminalState;

  // =============================================================================
  // Layout primitives (mirror of lib/ship-layout.js)
  // =============================================================================

  var SECTORS = {
    SHIP: 'ship',
    FORWARD: 'forward',
    STARBOARD: 'starboard',
    AFT: 'aft',
    PORT: 'port',
    DRIFT: 'drift'
  };

  var SECTOR_RANGES = {
    forward:   { start: 225, end: 315 },
    starboard: { start: 315, end: 45  },
    aft:       { start: 45,  end: 135 },
    port:      { start: 135, end: 225 }
  };

  var PRIORITY_RING = { 1: 0, 2: 1, 3: 2, 4: 3, 0: 4 };
  var RING_COUNT = 5;

  function hash32(str) {
    var h = 0x811c9dc5;
    for (var i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    h ^= h >>> 16;
    h = Math.imul(h, 0x85ebca6b);
    h ^= h >>> 13;
    h = Math.imul(h, 0xc2b2ae35);
    h ^= h >>> 16;
    return h >>> 0;
  }
  function hashFloat(str, salt) {
    return hash32((salt || '') + ':' + str) / 0x100000000;
  }

  function assignProjectSides(names) {
    var deduped = {};
    for (var i = 0; i < names.length; i++) {
      if (names[i]) deduped[names[i]] = true;
    }
    var sorted = Object.keys(deduped).sort();
    var sides = {};
    for (var j = 0; j < sorted.length; j++) {
      sides[sorted[j]] = j % 2 === 0 ? SECTORS.STARBOARD : SECTORS.PORT;
    }
    return sides;
  }

  function cardMatchesHeading(card, heading) {
    if (!heading || !heading.kind || !heading.name) return false;
    if (heading.kind === 'label') {
      var wanted = String(heading.name).toLowerCase();
      var labels = card.labels || [];
      for (var i = 0; i < labels.length; i++) {
        if (String(labels[i]).toLowerCase() === wanted) return true;
      }
      return false;
    }
    if (heading.kind === 'project') return card.projectName === heading.name;
    return false;
  }

  // Walk the same blocker/parent reachability BFS that computeProximityRings
  // uses, seeded from `shipCards` (in-progress), over the FULL unfiltered
  // card set. Shared by computeProximityRings (ring promotion) and
  // buildSegments (backlog exemption, LIN-1208) so the two questions —
  // "should this be promoted to the innermost ring" and "should this backlog
  // card be exempt from hiding" — use IDENTICAL relation semantics and cannot
  // drift apart. buildSegments calls this over the pre-filter `cards` array
  // specifically because a card the card-level filter removes can never be
  // rescued by computeProximityRings' own BFS afterward (it never reaches
  // the orbit at all). Mirror of lib/ship-layout.js computeShipReachableIds.
  function computeShipReachableIds(allCards, shipCards) {
    var shipIds = {};
    for (var si = 0; si < shipCards.length; si++) shipIds[shipCards[si].id] = true;
    var candidateById = {};
    var allById = {};
    for (var ai = 0; ai < allCards.length; ai++) {
      allById[allCards[ai].id] = allCards[ai];
      if (!shipIds[allCards[ai].id]) candidateById[allCards[ai].id] = allCards[ai];
    }

    var blockersOf = {};
    for (var bi2 = 0; bi2 < allCards.length; bi2++) {
      var bcard = allCards[bi2];
      var blocks = bcard.blocksIds || [];
      for (var b2 = 0; b2 < blocks.length; b2++) {
        if (!blockersOf[blocks[b2]]) blockersOf[blocks[b2]] = [];
        blockersOf[blocks[b2]].push(bcard.id);
      }
    }

    var visited = {};
    var queue = [];
    for (var sid in shipIds) { visited[sid] = true; queue.push(sid); }
    var reachable = {};

    while (queue.length > 0) {
      var id = queue.shift();
      var blockers = blockersOf[id] || [];
      for (var bi3 = 0; bi3 < blockers.length; bi3++) {
        var bId = blockers[bi3];
        if (!visited[bId] && candidateById[bId]) {
          visited[bId] = true;
          reachable[bId] = true;
          queue.push(bId);
        }
      }
      var asCard = allById[id];
      if (asCard && asCard.parentId && !visited[asCard.parentId]) {
        visited[asCard.parentId] = true;
        if (candidateById[asCard.parentId]) reachable[asCard.parentId] = true;
        queue.push(asCard.parentId);
      }
    }

    return reachable;
  }

  function buildSegments(cards, config) {
    config = config || {};
    var heading = config.heading || null;
    var showBacklog = config.showBacklog === true;
    var ship = [], heads = [], bugs = [], drift = [], byProject = {};
    for (var i = 0; i < cards.length; i++) {
      var c = cards[i];
      if (c.stateType === 'started') { ship.push(c); continue; }
      if (heading && cardMatchesHeading(c, heading)) { heads.push(c); continue; }
      var labels = (c.labels || []).map(function (l) { return String(l).toLowerCase(); });
      if (labels.indexOf('bug') !== -1) { bugs.push(c); continue; }
      if (c.projectName) {
        if (!byProject[c.projectName]) byProject[c.projectName] = [];
        byProject[c.projectName].push(c);
      } else {
        drift.push(c);
      }
    }

    // Backlog visibility filter (LIN-1208), default hidden. A card-level,
    // post-routing pass over every bucket. Exempts any backlog card that
    // transitively blocks, or is an ancestor of, in-progress work, via the
    // same reachability walk computeProximityRings uses for ring promotion
    // (computed once, over the full unfiltered `cards`).
    if (!showBacklog) {
      var reachable = computeShipReachableIds(cards, ship);
      var keepCard = function (card) {
        return card.stateType !== 'backlog' || reachable[card.id];
      };
      heads = heads.filter(keepCard);
      bugs = bugs.filter(keepCard);
      drift = drift.filter(keepCard);
      var fpnames = Object.keys(byProject);
      for (var fp = 0; fp < fpnames.length; fp++) {
        byProject[fpnames[fp]] = byProject[fpnames[fp]].filter(keepCard);
      }

      // Drained-project cleanup — a project whose cards were all backlog (and
      // not exempt) is left with an empty group by the filter above; drop it
      // rather than let it claim an arc with nothing to show. Checked by
      // emptiness, not "every card is backlog" (a group can end up holding
      // only an exempt backlog card, which must survive per the exemption).
      // skipBacklogProjects has its own opt-out, independent of showBacklog,
      // for this cleanup specifically (mirrors lib/ship-layout.js's config
      // knob — previously hardcoded unconditional here).
      var skipBacklogProjects = config.skipBacklogProjects !== false;
      if (skipBacklogProjects) {
        var pnames = Object.keys(byProject);
        for (var pn = 0; pn < pnames.length; pn++) {
          if (byProject[pnames[pn]].length === 0) delete byProject[pnames[pn]];
        }
      }
    }

    // Project-side alternation runs only over projects that produce segments
    // (i.e. have non-started, non-heading, non-bug cards). Keeps the project-
    // heading naturally out of the port/starboard rotation.
    var projectSide = assignProjectSides(Object.keys(byProject));

    var segments = [];

    // Forward: heading (always pushed when a heading is set so seam lines and
    // segment label render even with an empty arc).
    if (heading) {
      segments.push({
        id: 'heading:' + (heading.id || heading.name),
        label: heading.name,
        sector: SECTORS.FORWARD,
        range: { start: 225, end: 315 },
        cards: heads
      });
    }

    if (bugs.length > 0) {
      segments.push({
        id: 'bugs', label: 'BUGS', sector: SECTORS.AFT,
        range: { start: 45, end: 135 }, cards: bugs
      });
    }

    var starboardProjects = [], portProjects = [];
    var projectNames = Object.keys(byProject).sort();
    for (var p = 0; p < projectNames.length; p++) {
      var name = projectNames[p];
      var entry = { name: name, group: byProject[name] };
      if (projectSide[name] === SECTORS.PORT) portProjects.push(entry);
      else starboardProjects.push(entry);
    }
    pushProjectSegs(segments, starboardProjects, 315, 90, SECTORS.STARBOARD);
    pushProjectSegs(segments, portProjects, 135, 90, SECTORS.PORT);

    return {
      segments: segments,
      shipCards: ship,
      driftCards: drift,
      headingCards: heads,
      projectSide: projectSide
    };
  }

  function pushProjectSegs(out, projects, startAngle, sideSpan, sector) {
    if (projects.length === 0) return;
    var step = sideSpan / projects.length;
    for (var i = 0; i < projects.length; i++) {
      var start = (startAngle + i * step) % 360;
      var end = (startAngle + (i + 1) * step) % 360;
      out.push({
        id: 'project:' + projects[i].name,
        label: projects[i].name,
        sector: sector,
        projectName: projects[i].name,
        range: { start: start, end: end },
        cards: projects[i].group
      });
    }
  }

  function midpointAngle(range) {
    var span = sectorSpan(range);
    return ((range.start + span / 2) % 360 + 360) % 360;
  }

  function stableById(a, b) {
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  }

  function makePoint(geom, angle, radius, ring, subRing, sector, segmentId) {
    var rad = angle * Math.PI / 180;
    return {
      x: geom.centerX + radius * Math.cos(rad),
      y: geom.centerY + radius * Math.sin(rad),
      ring: ring, subRing: subRing, angle: angle, sector: sector,
      segmentId: segmentId || null
    };
  }

  function placeSegmentBucket(segment, geom, cardPitch, positions, proximityRings) {
    if (!segment.cards || segment.cards.length === 0) return;
    var byPriority = {};
    for (var i = 0; i < segment.cards.length; i++) {
      var c = segment.cards[i];
      var ring = (proximityRings && proximityRings[c.id] !== undefined)
        ? proximityRings[c.id]
        : priorityToRing(c.priority);
      if (!byPriority[ring]) byPriority[ring] = [];
      byPriority[ring].push(c);
    }
    var range = segment.range;
    var span = sectorSpan(range);
    var subRingStep = Math.max(geom.ringSpacing * 0.55, 75);
    var SEAM_CLEAR_PX = (cardPitch / 2) + 6;
    var ringKeys = Object.keys(byPriority).map(Number).sort(function (a, b) { return a - b; });

    for (var ri = 0; ri < ringKeys.length; ri++) {
      var baseRing = ringKeys[ri];
      // Topo-order bucket so blockers / parents slice into inner sub-rings.
      var group = orderByDependency(byPriority[baseRing]);
      var baseR = ringRadius(baseRing, geom);
      var subRing = 0, cursor = 0;
      while (cursor < group.length) {
        var r = baseR + subRing * subRingStep;
        var angBufDeg = (SEAM_CLEAR_PX / r) * (180 / Math.PI);
        var usable = Math.max(0, span - 2 * angBufDeg);
        var arc = (usable * Math.PI / 180) * r;
        var capacity = Math.max(1, Math.floor(arc / cardPitch) + 1);
        var remaining = group.length - cursor;
        var here = Math.min(capacity, remaining);
        // Cluster subtask siblings angularly within the sub-ring slice.
        var slice = clusterSubtaskSiblings(group.slice(cursor, cursor + here));
        var step = here > 1 ? usable / here : 0;
        var staggerOffset;
        if (here === 1) {
          staggerOffset = subRing % 2 === 0 ? usable / 3 : (2 * usable) / 3;
        } else {
          staggerOffset = subRing % 2 === 0 ? step / 2 : step;
        }

        for (var k = 0; k < here; k++) {
          var card = slice[k];
          var angle = ((range.start + angBufDeg + staggerOffset + k * step) % 360 + 360) % 360;
          var jitter = (hashFloat(card.id, 'r') - 0.5) * subRingStep * 0.2;
          positions[card.id] = makePoint(geom, angle, r + jitter, baseRing, subRing, segment.sector, segment.id);
        }
        cursor += here;
        subRing++;
      }
    }
  }

  // Topological order within a bucket. Mirror of lib/ship-layout.js
  // orderByDependency — Kahn's algorithm with stable id tiebreak.
  function orderByDependency(cards) {
    if (cards.length <= 1) return cards.slice();
    var idSet = {};
    for (var i = 0; i < cards.length; i++) idSet[cards[i].id] = true;
    var byId = {};
    for (var j = 0; j < cards.length; j++) byId[cards[j].id] = cards[j];
    var out = {};
    var indeg = {};
    for (var k = 0; k < cards.length; k++) indeg[cards[k].id] = 0;
    for (var n = 0; n < cards.length; n++) {
      var card = cards[n];
      var blocks = card.blocksIds || [];
      for (var b = 0; b < blocks.length; b++) {
        var blockedId = blocks[b];
        if (idSet[blockedId]) {
          if (!out[card.id]) out[card.id] = [];
          out[card.id].push(blockedId);
          indeg[blockedId] = indeg[blockedId] + 1;
        }
      }
      if (card.parentId && idSet[card.parentId]) {
        if (!out[card.parentId]) out[card.parentId] = [];
        out[card.parentId].push(card.id);
        indeg[card.id] = indeg[card.id] + 1;
      }
    }

    var ready = cards.filter(function (c) { return indeg[c.id] === 0; }).slice().sort(stableById);
    var result = [];
    while (ready.length > 0) {
      var cur = ready.shift();
      result.push(cur);
      var children = out[cur.id] || [];
      for (var ci = 0; ci < children.length; ci++) {
        var childId = children[ci];
        var d = indeg[childId] - 1;
        indeg[childId] = d;
        if (d === 0) {
          var cc = byId[childId];
          var ii = 0;
          while (ii < ready.length && stableById(ready[ii], cc) < 0) ii++;
          ready.splice(ii, 0, cc);
        }
      }
    }

    if (result.length < cards.length) {
      var seen = {};
      for (var s = 0; s < result.length; s++) seen[result[s].id] = true;
      var leftover = cards.filter(function (c) { return !seen[c.id]; }).slice().sort(stableById);
      for (var lo = 0; lo < leftover.length; lo++) result.push(leftover[lo]);
    }
    return result;
  }

  // Cluster subtask siblings inside a sub-ring slice. Mirror of
  // lib/ship-layout.js clusterSubtaskSiblings.
  function clusterSubtaskSiblings(orderedCards) {
    if (orderedCards.length <= 1) return orderedCards.slice();
    var idSet = {};
    for (var i = 0; i < orderedCards.length; i++) idSet[orderedCards[i].id] = true;
    var byId = {};
    for (var j = 0; j < orderedCards.length; j++) byId[orderedCards[j].id] = orderedCards[j];

    function familyKey(card) {
      var cur = card;
      while (cur.parentId) {
        if (idSet[cur.parentId]) cur = byId[cur.parentId];
        else return 'external:' + cur.parentId;
      }
      return 'root:' + cur.id;
    }

    var families = {};
    var familyOrder = [];
    for (var k = 0; k < orderedCards.length; k++) {
      var c = orderedCards[k];
      var key = familyKey(c);
      if (!families[key]) { families[key] = []; familyOrder.push(key); }
      families[key].push(c);
    }
    var result = [];
    for (var fo = 0; fo < familyOrder.length; fo++) {
      var fam = families[familyOrder[fo]];
      for (var f = 0; f < fam.length; f++) result.push(fam[f]);
    }
    return result;
  }

  function placeDriftBucket(cards, geom, cardPitch, positions) {
    if (cards.length === 0) return;
    var sorted = cards.slice().sort(stableById);
    var baseR = ringRadius(RING_COUNT, geom);
    var subRingStep = geom.ringSpacing * 0.4;
    var subRing = 0, cursor = 0;
    while (cursor < sorted.length) {
      var r = baseR + subRing * subRingStep;
      var arc = 2 * Math.PI * r;
      var capacity = Math.max(4, Math.floor(arc / cardPitch));
      var remaining = sorted.length - cursor;
      var here = Math.min(capacity, remaining);
      var step = 360 / here;
      for (var k = 0; k < here; k++) {
        var card = sorted[cursor + k];
        var angle = (k * step) % 360;
        var jitter = (hashFloat(card.id, 'r') - 0.5) * subRingStep * 0.25;
        positions[card.id] = makePoint(geom, angle, r + jitter, RING_COUNT, subRing, SECTORS.DRIFT);
      }
      cursor += here;
      subRing++;
    }
  }

  function runLayout(cards, geom, cardPitch, heading, cardSize, showBacklog) {
    var built = buildSegments(cards, { heading: heading || null, showBacklog: showBacklog === true });
    var orbitCards = built.driftCards.slice();
    for (var s = 0; s < built.segments.length; s++) {
      orbitCards = orbitCards.concat(built.segments[s].cards);
    }
    var proximityRings = computeProximityRings(orbitCards, built.shipCards);
    var positions = {};
    for (var s2 = 0; s2 < built.segments.length; s2++) {
      placeSegmentBucket(built.segments[s2], geom, cardPitch, positions, proximityRings);
    }
    placeDriftBucket(built.driftCards, geom, cardPitch, positions);
    resolveCollisions(positions, geom, cardSize || CARD_SIZE);
    return {
      positions: positions,
      segments: built.segments,
      shipCards: built.shipCards,
      driftCards: built.driftCards,
      headingCards: built.headingCards || []
    };
  }

  // Iterative anti-collision pass. Mirror of lib/ship-layout.js
  // resolveCollisions — nudges the lower-priority / further-out card of each
  // overlapping pair radially outward, preserving angle (and therefore
  // segment membership) by construction.
  function resolveCollisions(positions, geom, cardSize) {
    var W = cardSize.width, H = cardSize.height;
    var PAD = 4, STEP = 8, MAX_ITER = 80;
    var cx = geom.centerX, cy = geom.centerY;

    var entries = [];
    for (var id in positions) entries.push({ id: id, pos: positions[id] });

    for (var iter = 0; iter < MAX_ITER; iter++) {
      var moved = false;
      for (var i = 0; i < entries.length; i++) {
        for (var j = i + 1; j < entries.length; j++) {
          var ea = entries[i], eb = entries[j];
          var a = ea.pos, b = eb.pos;
          if (Math.abs(a.x - b.x) >= W + PAD) continue;
          if (Math.abs(a.y - b.y) >= H + PAD) continue;

          var loser;
          if (a.ring !== b.ring) {
            loser = a.ring > b.ring ? a : b;
          } else if (a.subRing !== b.subRing) {
            loser = a.subRing > b.subRing ? a : b;
          } else {
            var rA = Math.hypot(a.x - cx, a.y - cy);
            var rB = Math.hypot(b.x - cx, b.y - cy);
            if (Math.abs(rA - rB) > 0.5) {
              loser = rA > rB ? a : b;
            } else {
              loser = ea.id < eb.id ? b : a;
            }
          }
          var rL = Math.hypot(loser.x - cx, loser.y - cy) + STEP;
          var rad = loser.angle * Math.PI / 180;
          loser.x = cx + rL * Math.cos(rad);
          loser.y = cy + rL * Math.sin(rad);
          moved = true;
        }
      }
      if (!moved) break;
    }
  }

  function sectorSpan(range) {
    if (range.start <= range.end) return range.end - range.start;
    return (360 - range.start) + range.end;
  }

  function pickAngle(card, sector) {
    var h = hashFloat(card.id, 'a');
    if (sector === SECTORS.DRIFT) return h * 360;
    var range = SECTOR_RANGES[sector];
    if (!range) return h * 360;
    var span = sectorSpan(range);
    var usable = span * 0.8;
    var offset = span * 0.1;
    return ((range.start + offset + h * usable) % 360 + 360) % 360;
  }

  function priorityToRing(p) {
    return PRIORITY_RING[p] !== undefined ? PRIORITY_RING[p] : PRIORITY_RING[0];
  }

  // Mirror of lib/ship-layout.js computeProximityRings. Pipeline:
  //   1. Priority → initial ring
  //   2. completed/canceled → outermost
  //   3. blocker of in-progress (transitive) → innermost
  //   4. parent of in-progress descendant → innermost
  //   5. subtask coherence → min ring within subtask tree
  function computeProximityRings(orbitCards, shipCards) {
    var INNERMOST = 0;
    var OUTERMOST = RING_COUNT - 1;
    var orbitById = {};
    for (var i = 0; i < orbitCards.length; i++) orbitById[orbitCards[i].id] = orbitCards[i];
    var allCards = orbitCards.concat(shipCards || []);
    var allById = {};
    for (var j = 0; j < allCards.length; j++) allById[allCards[j].id] = allCards[j];

    var ring = {};
    for (var k = 0; k < orbitCards.length; k++) {
      ring[orbitCards[k].id] = priorityToRing(orbitCards[k].priority);
    }
    for (var k2 = 0; k2 < orbitCards.length; k2++) {
      var c2 = orbitCards[k2];
      if (isTerminalState(c2.stateType)) {
        ring[c2.id] = OUTERMOST;
      }
    }

    // Promotion BFS, delegated to computeShipReachableIds (LIN-1208) so this
    // walk and buildSegments' backlog exemption walk can never drift apart —
    // this call only ever sees `orbitCards` as candidates, same as before
    // the extraction.
    var reachable = computeShipReachableIds(allCards, shipCards || []);
    for (var rid in reachable) {
      if (orbitById[rid]) ring[rid] = INNERMOST;
    }

    var uf = {};
    for (var u = 0; u < orbitCards.length; u++) uf[orbitCards[u].id] = orbitCards[u].id;
    function find(x) {
      var root = x;
      while (uf[root] !== root) root = uf[root];
      var cur = x;
      while (uf[cur] !== root) { var next = uf[cur]; uf[cur] = root; cur = next; }
      return root;
    }
    function union(a, c) {
      var ra = find(a), rc = find(c);
      if (ra !== rc) uf[ra] = rc;
    }
    for (var p = 0; p < orbitCards.length; p++) {
      var cp = orbitCards[p];
      if (cp.parentId && orbitById[cp.parentId]) union(cp.id, cp.parentId);
    }
    var groupMin = {};
    for (var g = 0; g < orbitCards.length; g++) {
      var cg = orbitCards[g];
      var root = find(cg.id);
      var r = ring[cg.id];
      if (groupMin[root] === undefined || r < groupMin[root]) groupMin[root] = r;
    }
    for (var g2 = 0; g2 < orbitCards.length; g2++) {
      var cg2 = orbitCards[g2];
      var target = groupMin[find(cg2.id)];
      if (target !== undefined && target < ring[cg2.id]) ring[cg2.id] = target;
    }

    return ring;
  }

  function ringRadius(idx, geom) {
    var shipBound = Math.sqrt(geom.shipHalfWidth * geom.shipHalfWidth + geom.shipHalfHeight * geom.shipHalfHeight);
    var firstGap = geom.firstRingGap !== undefined ? geom.firstRingGap : 40;
    return shipBound + firstGap + idx * geom.ringSpacing;
  }

  function computePosition(card, sector, geom) {
    if (sector === SECTORS.SHIP) return null;
    var ring = priorityToRing(card.priority);
    var baseR = ringRadius(ring, geom);
    var angle = pickAngle(card, sector);
    var radialJitter = (hashFloat(card.id, 'r') - 0.5) * (geom.ringSpacing * 0.35);
    var radius = baseR + radialJitter;
    var rad = angle * Math.PI / 180;
    return {
      x: geom.centerX + radius * Math.cos(rad),
      y: geom.centerY + radius * Math.sin(rad),
      ring: ring,
      angle: angle
    };
  }

  // ===========================================================================
  // Orientation mode (LIN-301) — mirror of lib/ship-layout.js orientation path.
  //
  // Pure read of saved per-task bearings (window.__SHIP_DATA__.orientation) —
  // NO network/LLM call on the ship side (see LIN-298). Builds a SECOND set of
  // positions from the project-mode positions by overriding ONLY each card's
  // angle; the project radius is reused verbatim, so the toggle is a pure
  // angular swing and the readiness/priority axis is preserved.
  // ===========================================================================

  // 8-point compass bearing → canvas angle. N (bow / toward the north star) is
  // up (270°); S (drift) is down (90°); E/W (maintenance) are starboard/port.
  var BEARING_TO_ANGLE = {
    N: 270, NE: 315, E: 0, SE: 45, S: 90, SW: 135, W: 180, NW: 225
  };
  // ±half-fan for cards sharing a bearing anchor (keeps them in their 45° slice).
  var ORIENTATION_SPREAD = 18;

  function bearingToAngle(bearing, projectSector) {
    if (!Object.prototype.hasOwnProperty.call(BEARING_TO_ANGLE, bearing)) return null;
    if (bearing === 'E' || bearing === 'W') {
      if (projectSector === SECTORS.STARBOARD) return BEARING_TO_ANGLE.E;
      if (projectSector === SECTORS.PORT) return BEARING_TO_ANGLE.W;
    }
    return BEARING_TO_ANGLE[bearing];
  }

  // Returns { positions: {id→point}, flags: {id→{archived}} }. Started/hub cards
  // are absent from `positions` by construction, so they stay on the ship.
  // archived → off-compass flag (position kept, radius invariant honoured);
  // no/unknown bearing → keep project angle (graceful fallback).
  function orientationLayout(cards, positions, geom, orientation) {
    orientation = orientation || [];
    var byIdent = {};
    for (var o = 0; o < orientation.length; o++) {
      var rec = orientation[o];
      if (rec && rec.identifier) byIdent[rec.identifier] = rec;
    }
    var cardById = {};
    for (var c = 0; c < cards.length; c++) cardById[cards[c].id] = cards[c];
    var cx = geom.centerX, cy = geom.centerY;

    var resolved = [];
    for (var id in positions) {
      var card = cardById[id];
      if (!card) continue;
      var pos = positions[id];
      var radius = Math.hypot(pos.x - cx, pos.y - cy);
      var r = byIdent[card.identifier];
      if (r && r.archived) {
        resolved.push({ id: id, pos: pos, radius: radius, angle: pos.angle, archived: true, swung: false });
        continue;
      }
      var anchor = r ? bearingToAngle(r.bearing, pos.sector) : null;
      if (anchor === null) {
        resolved.push({ id: id, pos: pos, radius: radius, angle: pos.angle, archived: false, swung: false });
        continue;
      }
      resolved.push({ id: id, pos: pos, radius: radius, anchor: anchor, archived: false, swung: true });
    }

    // Fan same-anchor cards across ±ORIENTATION_SPREAD (radius preserved).
    var groups = {};
    for (var i = 0; i < resolved.length; i++) {
      if (!resolved[i].swung) continue;
      var key = resolved[i].anchor;
      if (!groups[key]) groups[key] = [];
      groups[key].push(resolved[i]);
    }
    for (var k in groups) {
      var group = groups[k];
      group.sort(stableById);
      var n = group.length;
      for (var g = 0; g < n; g++) {
        var t = n > 1 ? g / (n - 1) : 0.5;
        var offset = (t - 0.5) * 2 * ORIENTATION_SPREAD;
        group[g].angle = ((group[g].anchor + offset) % 360 + 360) % 360;
      }
    }

    var outPositions = {}, flags = {};
    for (var p = 0; p < resolved.length; p++) {
      var rr = resolved[p];
      var rad = rr.angle * Math.PI / 180;
      outPositions[rr.id] = {
        x: cx + rr.radius * Math.cos(rad),
        y: cy + rr.radius * Math.sin(rad),
        ring: rr.pos.ring, subRing: rr.pos.subRing,
        angle: rr.angle, radius: rr.radius,
        sector: rr.pos.sector, segmentId: rr.pos.segmentId || null
      };
      if (rr.archived) flags[rr.id] = { archived: true };
    }
    return { positions: outPositions, flags: flags };
  }

  function computeShipDimensions(n, cardSize) {
    var rows = Math.max(1, Math.ceil(n / 2));
    var GRID_PAD = 16, LABEL_AREA = 20, GAP = 8;
    return {
      width: 2 * cardSize.width + GAP + 2 * GRID_PAD,
      height: rows * cardSize.height + (rows - 1) * GAP + LABEL_AREA + 2 * GRID_PAD,
      rows: rows,
      padding: GRID_PAD,
      labelArea: LABEL_AREA,
      gap: GAP
    };
  }

  // =============================================================================
  // Card markup (matches swim's .swim-box)
  // =============================================================================

  // Canonical client escaper lives in common.js (window.escapeHtml, LIN-422),
  // loaded before this file on the ship page.
  const escapeHtml = window.escapeHtml;
  const computeFitZoom = window.computeFitZoom;

  function stateIndicator(stateType) {
    if (isTerminalState(stateType)) return '<span class="swim-box-state done status-pill__char status-pill--done">' + (stateType === 'completed' ? '✓' : '✕') + '</span>';
    switch (stateType) {
      case 'started': return '<span class="swim-box-state in-progress status-pill__char status-pill--in-progress">◐</span>';
      case 'backlog': return '<span class="swim-box-state backlog status-pill__char status-pill--backlog">◌</span>';
      default: return '<span class="swim-box-state todo status-pill__char status-pill--todo">○</span>';
    }
  }

  function stateClass(stateType) {
    return 'state-' + (stateType || 'unstarted');
  }

  function renderCardHtml(card) {
    return (
      '<div class="swim-box ' + stateClass(card.stateType) +
      '" data-issue-id="' + escapeHtml(card.id) + '">' +
      stateIndicator(card.stateType) +
      '<span class="swim-box-title">' + escapeHtml(card.title || '') + '</span>' +
      '<span class="swim-box-id">' + escapeHtml(card.identifier || '') + '</span>' +
      '</div>'
    );
  }

  // =============================================================================
  // Render
  // =============================================================================

  // height matches the natural rendered swim-box at width 160 (line-clamp 2 +
  // swim.css padding). Used for collision detection; the ship rect's actual
  // height is measured from the DOM (see render()).
  var CARD_SIZE = { width: 160, height: 69 };
  // Priority bands. ringSpacing must comfortably fit two sub-rings (subRingStep
  // ≥ cardHeight + small gap = 75). 150 leaves 75px headroom = exactly two
  // sub-ring layers per band before bleeding into the next priority.
  var RING_SPACING = 150;
  var FIRST_RING_GAP = 40;
  var SECTOR_LABEL_OFFSET = 36; // px past outer ring
  var CARD_PITCH = 180; // min spacing between card centres along an arc

  function loadHeading() {
    try {
      var raw = window.localStorage.getItem('ship-settings');
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      var h = parsed && parsed.heading;
      if (!h || !h.kind || !h.name) return null;
      return h;
    } catch (e) {
      return null;
    }
  }

  function saveHeading(heading) {
    try {
      var raw = window.localStorage.getItem('ship-settings');
      var parsed = raw ? JSON.parse(raw) : {};
      parsed.heading = heading || null;
      window.localStorage.setItem('ship-settings', JSON.stringify(parsed));
    } catch (e) { /* ignore */ }
  }

  // Layout mode ('project' | 'orientation'), persisted alongside heading in the
  // shared ship-settings blob. Orientation requires saved bearings; loadMode
  // falls back to 'project' when none exist so a stale preference can't strand
  // the user on an empty mode.
  function hasOrientationData() {
    var data = window.__SHIP_DATA__ || {};
    return Array.isArray(data.orientation) && data.orientation.length > 0;
  }

  function loadMode() {
    if (!hasOrientationData()) return 'project';
    try {
      var raw = window.localStorage.getItem('ship-settings');
      if (!raw) return 'project';
      var parsed = JSON.parse(raw);
      return parsed && parsed.mode === 'orientation' ? 'orientation' : 'project';
    } catch (e) {
      return 'project';
    }
  }

  function saveMode(mode) {
    try {
      var raw = window.localStorage.getItem('ship-settings');
      var parsed = raw ? JSON.parse(raw) : {};
      parsed.mode = mode === 'orientation' ? 'orientation' : 'project';
      window.localStorage.setItem('ship-settings', JSON.stringify(parsed));
    } catch (e) { /* ignore */ }
  }

  // Backlog visibility (LIN-1208), persisted alongside heading/mode in the
  // shared ship-settings blob. Default hidden — a missing or corrupt blob
  // falls back to `false`, same as loadMode's safe default, so a stale
  // preference can never strand the user off the default view.
  function loadShowBacklog() {
    try {
      var raw = window.localStorage.getItem('ship-settings');
      if (!raw) return false;
      var parsed = JSON.parse(raw);
      return parsed && parsed.showBacklog === true;
    } catch (e) {
      return false;
    }
  }

  function saveShowBacklog(showBacklog) {
    try {
      var raw = window.localStorage.getItem('ship-settings');
      var parsed = raw ? JSON.parse(raw) : {};
      parsed.showBacklog = showBacklog === true;
      window.localStorage.setItem('ship-settings', JSON.stringify(parsed));
    } catch (e) { /* ignore */ }
  }

  // Shared across render() and the toggle's angular tween: per orbit card its
  // radius (constant across modes) and the two target angles, plus the geometry
  // and segment lists needed to redraw guides/labels after a mode switch.
  var viewState = {
    mode: 'project',
    geom: null,
    ship: null,
    canvasSize: 0,
    segments: [],
    orientFlags: {},
    // id → { radius, projectAngle, orientationAngle, bearing }
    cardAngles: {},
    animating: false,
    // First-paint fit zoom (LIN-1221 F1). render() recomputes this every pass so
    // resetView() can return to "fit" rather than a hardcoded 100% that re-clips
    // the graph on a phone. Applied as the live zoom only on the first render.
    fitZoom: 1,
    hasFitOnce: false
  };

  function uniqueProjects(issues) {
    var seen = {};
    var names = [];
    for (var i = 0; i < issues.length; i++) {
      var n = issues[i].projectName;
      if (n && !seen[n]) { seen[n] = true; names.push(n); }
    }
    names.sort();
    return names;
  }

  function uniqueLabels(issues) {
    var seen = {};
    var names = [];
    for (var i = 0; i < issues.length; i++) {
      var labels = issues[i].labels || [];
      for (var j = 0; j < labels.length; j++) {
        var n = String(labels[j]);
        var k = n.toLowerCase();
        if (!seen[k]) { seen[k] = true; names.push(n); }
      }
    }
    names.sort(function (a, b) { return a.toLowerCase().localeCompare(b.toLowerCase()); });
    return names;
  }

  function render() {
    var data = window.__SHIP_DATA__ || { issues: [] };
    var issues = data.issues || [];
    var heading = loadHeading();
    var showBacklog = loadShowBacklog();

    // The rect's *width* is deterministic (2-wide silhouette is constant).
    // Its *height* depends on the natural rendered height of swim-box cards,
    // which varies with font, padding, line-clamp, etc. We trust the DOM:
    //   1) Render the WIP cards into the rect with width + padding set inline
    //      but height left CSS-auto.
    //   2) Read offsetHeight back. That's the authoritative height.
    //   3) Use it for shipHalfHeight in the orbit layout.
    //
    // This makes the rect resilient to swim-box style changes — there's no
    // fragile CARD_SIZE.height constant to keep in sync.
    var inProgressCount = 0;
    var shipCardsPreview = [];
    for (var ii = 0; ii < issues.length; ii++) {
      if (issues[ii].stateType === 'started') {
        inProgressCount++;
        shipCardsPreview.push(issues[ii]);
      }
    }

    // Compute width-only dimensions (height is a placeholder we'll overwrite).
    var ship = computeShipDimensions(Math.max(1, inProgressCount), CARD_SIZE);

    // Pre-render WIP cards into the rect so we can measure the natural height.
    var shipElPre = document.getElementById('ship-rect');
    var shipCardsElPre = document.getElementById('ship-rect-cards');
    shipCardsElPre.innerHTML = shipCardsPreview.length === 0
      ? '<div class="ship-rect-empty">no work in progress</div>'
      : shipCardsPreview.map(renderCardHtml).join('');
    shipElPre.style.width = ship.width + 'px';
    shipElPre.style.height = ''; // let CSS size to content
    shipElPre.style.padding =
      (ship.padding + ship.labelArea) + 'px ' +
      ship.padding + 'px ' +
      ship.padding + 'px';
    // Off-canvas while we measure to avoid a layout flash.
    shipElPre.style.left = '-99999px';
    shipElPre.style.top = '-99999px';
    var measuredHeight = shipElPre.offsetHeight;
    // Empty-state fallback: keep a sensible minimum so the silhouette persists.
    if (!measuredHeight || measuredHeight < 80) {
      measuredHeight = 80;
    }
    ship.height = measuredHeight;

    var geom = {
      centerX: 0, centerY: 0,
      shipHalfWidth: ship.width / 2,
      shipHalfHeight: ship.height / 2,
      ringSpacing: RING_SPACING,
      firstRingGap: FIRST_RING_GAP
    };

    // Sized canvas needs to know the maximum sub-ring used, which depends on
    // density. Run the layout once at a placeholder centre, measure max radius,
    // then size canvas and re-run with proper centre.
    geom.centerX = 0; geom.centerY = 0;
    var probe = runLayout(issues, geom, CARD_PITCH, heading, null, showBacklog);
    var maxR = ringRadius(RING_COUNT - 1, geom);
    for (var id in probe.positions) {
      var p = probe.positions[id];
      var d = Math.sqrt(p.x * p.x + p.y * p.y);
      if (d > maxR) maxR = d;
    }
    var halfSize = Math.ceil(maxR + CARD_SIZE.width / 2 + SECTOR_LABEL_OFFSET + 16);

    // Measure the REAL viewport the canvas scrolls in. `.ship-page` height is
    // driven off the measured canvas top (--ship-top; see measureCanvasOffset),
    // so clientHeight is the true available height here — the single fact F1's
    // fit and F2's page-fit share (LIN-1221).
    var pageEl = document.querySelector('.ship-page');
    var viewportW = pageEl ? pageEl.clientWidth : 1200;
    var viewportH = pageEl ? pageEl.clientHeight : 800;
    var canvasSize = Math.max(viewportW, viewportH, halfSize * 2);

    // First-paint fit (LIN-1221 F1): the content box is centred and spans
    // 2×halfSize in each axis. Fit it into the true viewport so the graph is
    // visible on load instead of clipping off-canvas. resetView() reuses this.
    var contentExtent = halfSize * 2;
    viewState.fitZoom = computeFitZoom({
      contentWidth: contentExtent,
      contentHeight: contentExtent,
      availWidth: viewportW,
      availHeight: viewportH,
      // The fit gets a lower floor than the interactive MIN_ZOOM (0.3): a tall,
      // narrow phone needs to zoom out past the button floor to show the whole
      // graph without off-canvas clipping (the F1 acceptance). resetView()
      // applies fitZoom directly, so it can reach this floor too.
      minZoom: FIT_MIN_ZOOM
    });
    if (!viewState.hasFitOnce) {
      zoom = viewState.fitZoom;
      viewState.hasFitOnce = true;
    }

    geom.centerX = canvasSize / 2;
    geom.centerY = canvasSize / 2;
    var result = runLayout(issues, geom, CARD_PITCH, heading, null, showBacklog);

    // Orientation mode (LIN-301): a parallel set of positions derived from the
    // project positions — same radius, angle swung to each task's saved bearing.
    // Pure read of __SHIP_DATA__.orientation; no LLM call. Empty/absent → the
    // orientation map just equals project positions and the toggle stays inert.
    var orientationData = (window.__SHIP_DATA__ && window.__SHIP_DATA__.orientation) || [];
    var orient = orientationLayout(issues, result.positions, geom, orientationData);
    var mode = loadMode();

    // Stash everything the angular tween needs: per orbit card its constant
    // radius and the two target angles, plus geometry for redrawing guides.
    var recByIdent = {};
    for (var oi = 0; oi < orientationData.length; oi++) {
      if (orientationData[oi] && orientationData[oi].identifier) {
        recByIdent[orientationData[oi].identifier] = orientationData[oi];
      }
    }
    var identById = {};
    for (var ic = 0; ic < issues.length; ic++) identById[issues[ic].id] = issues[ic].identifier;

    var cardAngles = {};
    for (var pid in result.positions) {
      var pp = result.positions[pid];
      var op = orient.positions[pid] || pp;
      var rec = recByIdent[identById[pid]] || null;
      cardAngles[pid] = {
        radius: Math.hypot(pp.x - geom.centerX, pp.y - geom.centerY),
        projectAngle: pp.angle,
        orientationAngle: op.angle,
        bearing: rec ? rec.bearing : null
      };
    }
    viewState.mode = mode;
    viewState.geom = geom;
    viewState.ship = ship;
    viewState.canvasSize = canvasSize;
    viewState.segments = result.segments;
    viewState.orientFlags = orient.flags;
    viewState.cardAngles = cardAngles;

    var canvas = document.getElementById('ship-canvas');
    canvas.style.width = canvasSize + 'px';
    canvas.style.height = canvasSize + 'px';
    // Re-apply the current zoom: sizes #ship-stage to canvasSize × zoom and
    // scales the canvas. Preserves zoom across re-renders (e.g. heading change).
    applyZoomTransform();

    // Ship rect — set padding inline so CSS can't drift from the JS-computed
    // dimensions. Top padding includes label-area + grid-pad; the other three
    // sides use grid-pad so breathing is consistent around the WIP grid.
    var shipEl = document.getElementById('ship-rect');
    shipEl.style.left = (geom.centerX - ship.width / 2) + 'px';
    shipEl.style.top = (geom.centerY - ship.height / 2) + 'px';
    shipEl.style.width = ship.width + 'px';
    shipEl.style.height = ship.height + 'px';
    shipEl.style.padding =
      (ship.padding + ship.labelArea) + 'px ' +
      ship.padding + 'px ' +
      ship.padding + 'px';

    var shipCardsEl = document.getElementById('ship-rect-cards');
    if (result.shipCards.length === 0) {
      shipCardsEl.innerHTML = '<div class="ship-rect-empty">no work in progress</div>';
    } else {
      shipCardsEl.innerHTML = result.shipCards.map(renderCardHtml).join('');
    }

    // Orbit — cards are placed at the *active* mode's position. Project-mode
    // placement is byte-for-byte the pre-LIN-301 path (orient positions equal
    // project positions when there are no bearings), so project mode is
    // untouched and additive.
    var orbit = document.getElementById('ship-orbit');
    orbit.innerHTML = '';
    var fragments = [];
    for (var i = 0; i < issues.length; i++) {
      var card = issues[i];
      var projPos = result.positions[card.id];
      if (!projPos) continue;
      var pos = (mode === 'orientation' && orient.positions[card.id]) || projPos;
      var el = document.createElement('div');
      el.innerHTML = renderCardHtml(card);
      var node = el.firstChild;
      node.style.left = pos.x + 'px';
      node.style.top = pos.y + 'px';
      node.setAttribute('data-sector', pos.sector);
      node.setAttribute('data-ring', pos.ring);
      node.setAttribute('data-sub-ring', pos.subRing);
      if (pos.segmentId) node.setAttribute('data-segment', pos.segmentId);
      applyOrientationAttrs(node, card.id, mode);
      fragments.push(node);
    }
    fragments.forEach(function (n) { orbit.appendChild(n); });

    // LIN-291: execution-drift overlay attaches here. The same #ship-canvas
    // carries three independent layers — the SVG guide (.ship-sector-guide,
    // z below cards), the #ship-orbit card layer, and the absolute labels.
    // A future drift overlay should append its own sibling layer onto
    // #ship-canvas keyed by data-issue-id (reusing viewState.cardAngles for
    // per-card x/y); it must not mutate orbit card positions, so it composes
    // cleanly with the orientation tween. Not implemented here (sibling ticket).
    drawModeGuides(mode);
    renderHeadingControl(heading, issues, geom, ship);
    renderModeControl(mode);
    renderBacklogControl(showBacklog);

    if (pageEl) {
      pageEl.scrollLeft = geom.centerX * zoom - viewportW / 2;
      pageEl.scrollTop = geom.centerY * zoom - viewportH / 2;
    }
  }

  // ===========================================================================
  // Heading control (chip + picker, positioned above the ship rect)
  // ===========================================================================

  function renderHeadingControl(heading, issues, geom, ship) {
    var control = document.getElementById('ship-heading-control');
    if (!control) return;

    // Lift the chip well above the segment-label horizon (segment labels sit
    // ~26px past the ship edge). Sitting at that horizon makes the chip read
    // as "label of the top segment" rather than "annotation of the whole
    // chart"; pushing it higher gives the chart its top.
    var CHIP_GAP = 100; // px above the ship rect
    control.style.left = geom.centerX + 'px';
    control.style.top = (geom.centerY - ship.height / 2 - CHIP_GAP) + 'px';

    // Chip text
    var chipText = document.getElementById('ship-heading-chip-text');
    if (heading) {
      chipText.textContent = heading.name;
      chipText.parentElement.setAttribute('data-state', 'set');
    } else {
      chipText.textContent = 'pick a heading';
      chipText.parentElement.setAttribute('data-state', 'empty');
    }

    // Dropdown options (rebuild every render so newly-loaded issues show up).
    var projectSel = document.getElementById('ship-heading-project');
    var labelSel = document.getElementById('ship-heading-label');
    var projects = uniqueProjects(issues);
    var labels = uniqueLabels(issues);

    rebuildSelect(projectSel, projects,
      heading && heading.kind === 'project' ? heading.name : '');
    rebuildSelect(labelSel, labels,
      heading && heading.kind === 'label' ? heading.name : '');
  }

  function rebuildSelect(sel, names, currentValue) {
    while (sel.options.length > 1) sel.remove(1); // keep "— none —"
    for (var i = 0; i < names.length; i++) {
      var opt = document.createElement('option');
      opt.value = names[i];
      opt.textContent = names[i];
      sel.appendChild(opt);
    }
    sel.value = currentValue || '';
  }

  function wireHeadingControl() {
    var chip = document.getElementById('ship-heading-chip');
    var picker = document.getElementById('ship-heading-picker');
    var projectSel = document.getElementById('ship-heading-project');
    var labelSel = document.getElementById('ship-heading-label');
    var clearBtn = document.getElementById('ship-heading-clear');
    if (!chip || !picker) return;

    chip.addEventListener('click', function (e) {
      e.stopPropagation();
      var open = !picker.classList.contains('hidden');
      if (open) {
        picker.classList.add('hidden');
        chip.setAttribute('aria-expanded', 'false');
      } else {
        picker.classList.remove('hidden');
        chip.setAttribute('aria-expanded', 'true');
      }
    });

    projectSel.addEventListener('change', function () {
      if (projectSel.value) {
        saveHeading({ kind: 'project', name: projectSel.value });
        labelSel.value = ''; // mutually exclusive
      } else {
        saveHeading(null);
      }
      picker.classList.add('hidden');
      chip.setAttribute('aria-expanded', 'false');
      render();
    });

    labelSel.addEventListener('change', function () {
      if (labelSel.value) {
        saveHeading({ kind: 'label', name: labelSel.value });
        projectSel.value = ''; // mutually exclusive
      } else {
        saveHeading(null);
      }
      picker.classList.add('hidden');
      chip.setAttribute('aria-expanded', 'false');
      render();
    });

    clearBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      saveHeading(null);
      picker.classList.add('hidden');
      chip.setAttribute('aria-expanded', 'false');
      render();
    });

    document.addEventListener('click', function (e) {
      if (picker.classList.contains('hidden')) return;
      if (picker.contains(e.target) || chip.contains(e.target)) return;
      picker.classList.add('hidden');
      chip.setAttribute('aria-expanded', 'false');
    });
  }

  // ===========================================================================
  // Mode control + orientation guides + angular tween (LIN-301)
  // ===========================================================================

  // Tag an orbit node with its bearing / off-compass state. Only meaningful in
  // orientation mode; project mode leaves these attributes off.
  function applyOrientationAttrs(node, id, mode) {
    if (mode !== 'orientation') return;
    var info = viewState.cardAngles[id];
    if (info && info.bearing) node.setAttribute('data-bearing', info.bearing);
    if (viewState.orientFlags[id] && viewState.orientFlags[id].archived) {
      node.setAttribute('data-overboard', 'true');
      node.classList.add('ship-overboard');
    }
  }

  function renderModeControl(mode) {
    var control = document.getElementById('ship-mode-control');
    if (!control) return;
    var projectBtn = document.getElementById('ship-mode-project');
    var orientBtn = document.getElementById('ship-mode-orientation');
    var note = document.getElementById('ship-mode-note');
    var enabled = hasOrientationData();

    if (orientBtn) orientBtn.disabled = !enabled;
    if (note) {
      if (enabled) {
        note.classList.add('hidden');
        note.textContent = '';
      } else {
        note.textContent = 'run a roadmap report to orient';
        note.classList.remove('hidden');
      }
    }
    if (projectBtn) {
      projectBtn.setAttribute('aria-pressed', mode === 'project' ? 'true' : 'false');
      projectBtn.classList.toggle('active', mode === 'project');
    }
    if (orientBtn) {
      orientBtn.setAttribute('aria-pressed', mode === 'orientation' ? 'true' : 'false');
      orientBtn.classList.toggle('active', mode === 'orientation');
    }
  }

  // Backlog visibility control (LIN-1208). Fixed, outside the scaled stage,
  // always rendered (including when the workspace has no backlog cards).
  // Attribute-only updates — never innerHTML — so a click never rebuilds the
  // focused button and drops focus (the reviewed defect class this codebase
  // already tracks; see next-run.js / this file's own mode/heading controls).
  function renderBacklogControl(showBacklog) {
    var btn = document.getElementById('ship-backlog-toggle');
    if (!btn) return;
    btn.setAttribute('aria-pressed', showBacklog ? 'true' : 'false');
    btn.classList.toggle('active', showBacklog);
    btn.textContent = showBacklog ? 'backlog: shown' : 'backlog: hidden';
  }

  function wireBacklogControl() {
    var btn = document.getElementById('ship-backlog-toggle');
    if (!btn) return;
    btn.addEventListener('click', function () {
      var next = !loadShowBacklog();
      saveShowBacklog(next);
      render();
    });
  }

  // Mode-aware reference layer: project mode keeps the project segment guides;
  // orientation mode swaps in a compass rose so the bearings read.
  function drawModeGuides(mode) {
    if (mode === 'orientation') {
      drawCompassGuides(viewState.geom, viewState.canvasSize, viewState.ship);
    } else {
      drawSegmentGuides(viewState.geom, viewState.canvasSize, viewState.ship, viewState.segments);
    }
  }

  // Compass rose for orientation mode: concentric priority rings (shared with
  // project mode), eight bearing spokes, and cardinal labels naming the metaphor
  // (bow = aligned, aft = drift, port/starboard = maintenance).
  var COMPASS_LABELS = {
    N:  'aligned',
    E:  'maintain',
    S:  'drift',
    W:  'maintain'
  };
  function drawCompassGuides(geom, canvasSize, ship) {
    var existing = document.querySelector('.ship-sector-guide');
    if (existing) existing.remove();
    var existingLabels = document.querySelectorAll('.ship-sector-label');
    existingLabels.forEach(function (n) { n.remove(); });

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ship-sector-guide');
    svg.setAttribute('viewBox', '0 0 ' + canvasSize + ' ' + canvasSize);
    svg.setAttribute('width', canvasSize);
    svg.setAttribute('height', canvasSize);

    for (var r = 0; r < RING_COUNT; r++) {
      var radius = ringRadius(r, geom);
      var circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', geom.centerX);
      circle.setAttribute('cy', geom.centerY);
      circle.setAttribute('r', radius);
      svg.appendChild(circle);
    }

    var shipBound = Math.sqrt(geom.shipHalfWidth * geom.shipHalfWidth + geom.shipHalfHeight * geom.shipHalfHeight);
    var spokeInner = shipBound + 6;
    var spokeOuter = ringRadius(RING_COUNT - 1, geom) + RING_SPACING * 0.9;
    var bearings = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    for (var b = 0; b < bearings.length; b++) {
      var a = BEARING_TO_ANGLE[bearings[b]];
      var rad = a * Math.PI / 180;
      var line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', geom.centerX + spokeInner * Math.cos(rad));
      line.setAttribute('y1', geom.centerY + spokeInner * Math.sin(rad));
      line.setAttribute('x2', geom.centerX + spokeOuter * Math.cos(rad));
      line.setAttribute('y2', geom.centerY + spokeOuter * Math.sin(rad));
      // Cardinal spokes solid, diagonals faint — set via class for CSS.
      if (bearings[b].length === 2) line.setAttribute('class', 'ship-compass-diagonal');
      svg.appendChild(line);
    }

    document.getElementById('ship-canvas').insertBefore(svg, document.getElementById('ship-rect'));

    var canvasEl = document.getElementById('ship-canvas');
    var labelR = spokeOuter + 8;
    var cardinals = ['N', 'E', 'S', 'W'];
    for (var c = 0; c < cardinals.length; c++) {
      var key = cardinals[c];
      var ang = BEARING_TO_ANGLE[key] * Math.PI / 180;
      var labEl = document.createElement('div');
      labEl.className = 'ship-sector-label ship-compass-label';
      labEl.setAttribute('data-bearing', key);
      labEl.textContent = key + ' · ' + COMPASS_LABELS[key];
      labEl.style.transform = 'translate(-50%, -50%)';
      labEl.style.left = (geom.centerX + labelR * Math.cos(ang)) + 'px';
      labEl.style.top = (geom.centerY + labelR * Math.sin(ang)) + 'px';
      canvasEl.appendChild(labEl);
    }
  }

  // Toggle modes with a pure angular tween: each orbit card swings along its
  // ring (radius constant) from its current-mode angle to the target-mode
  // angle. Hub/in-progress cards are not in the orbit, so they never move.
  function setMode(mode, animate) {
    if (viewState.animating) return;
    mode = mode === 'orientation' ? 'orientation' : 'project';
    if (!hasOrientationData()) mode = 'project';
    var prev = viewState.mode;
    saveMode(mode);
    viewState.mode = mode;
    renderModeControl(mode);
    if (prev === mode) { drawModeGuides(mode); return; }

    var geom = viewState.geom;
    var orbit = document.getElementById('ship-orbit');
    var nodes = orbit ? orbit.querySelectorAll('.swim-box') : [];
    var tweens = [];
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var id = node.getAttribute('data-issue-id');
      var info = viewState.cardAngles[id];
      if (!info) continue;
      var from = mode === 'orientation' ? info.projectAngle : info.orientationAngle;
      var to = mode === 'orientation' ? info.orientationAngle : info.projectAngle;
      var delta = ((to - from + 540) % 360) - 180; // shortest angular path
      tweens.push({ node: node, radius: info.radius, from: from, delta: delta });
    }

    // Swap the reference layer to the target mode up front so cards swing into
    // the right context.
    drawModeGuides(mode);

    if (!animate || tweens.length === 0) { finishMode(mode); return; }

    viewState.animating = true;
    var DURATION = 420;
    var start = null;
    function frame(ts) {
      if (start === null) start = ts;
      var t = Math.min(1, (ts - start) / DURATION);
      var eased = t < 0.5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2; // easeInOutQuad
      for (var j = 0; j < tweens.length; j++) {
        var tw = tweens[j];
        var ang = (tw.from + tw.delta * eased) * Math.PI / 180;
        tw.node.style.left = (geom.centerX + tw.radius * Math.cos(ang)) + 'px';
        tw.node.style.top = (geom.centerY + tw.radius * Math.sin(ang)) + 'px';
      }
      if (t < 1) {
        requestAnimationFrame(frame);
      } else {
        viewState.animating = false;
        finishMode(mode);
      }
    }
    requestAnimationFrame(frame);
  }

  // Snap orbit cards to their exact final angle and refresh bearing/overboard
  // attributes for the settled mode.
  function finishMode(mode) {
    var geom = viewState.geom;
    var orbit = document.getElementById('ship-orbit');
    if (!orbit) return;
    var nodes = orbit.querySelectorAll('.swim-box');
    for (var i = 0; i < nodes.length; i++) {
      var node = nodes[i];
      var id = node.getAttribute('data-issue-id');
      var info = viewState.cardAngles[id];
      if (!info) continue;
      var finalAngle = mode === 'orientation' ? info.orientationAngle : info.projectAngle;
      var ang = finalAngle * Math.PI / 180;
      node.style.left = (geom.centerX + info.radius * Math.cos(ang)) + 'px';
      node.style.top = (geom.centerY + info.radius * Math.sin(ang)) + 'px';
      node.removeAttribute('data-bearing');
      node.removeAttribute('data-overboard');
      node.classList.remove('ship-overboard');
      applyOrientationAttrs(node, id, mode);
    }
  }

  function wireModeControl() {
    var projectBtn = document.getElementById('ship-mode-project');
    var orientBtn = document.getElementById('ship-mode-orientation');
    if (projectBtn) projectBtn.addEventListener('click', function () { setMode('project', true); });
    if (orientBtn) orientBtn.addEventListener('click', function () {
      if (orientBtn.disabled) return;
      setMode('orientation', true);
    });
  }

  function drawSegmentGuides(geom, canvasSize, ship, segments) {
    var existing = document.querySelector('.ship-sector-guide');
    if (existing) existing.remove();
    var existingLabels = document.querySelectorAll('.ship-sector-label');
    existingLabels.forEach(function (n) { n.remove(); });

    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('class', 'ship-sector-guide');
    svg.setAttribute('viewBox', '0 0 ' + canvasSize + ' ' + canvasSize);
    svg.setAttribute('width', canvasSize);
    svg.setAttribute('height', canvasSize);

    // Concentric rings (subtle reference for priority bands)
    for (var r = 0; r < RING_COUNT; r++) {
      var radius = ringRadius(r, geom);
      var circle = document.createElementNS('http://www.w3.org/2000/svg', 'circle');
      circle.setAttribute('cx', geom.centerX);
      circle.setAttribute('cy', geom.centerY);
      circle.setAttribute('r', radius);
      svg.appendChild(circle);
    }

    // Seam lines: one at every unique segment boundary angle. Cardinal seams
    // (between sides) and inter-project seams (within a side) both included.
    var shipBound = Math.sqrt(geom.shipHalfWidth * geom.shipHalfWidth + geom.shipHalfHeight * geom.shipHalfHeight);
    var seamInner = shipBound + 6;
    var seamOuter = ringRadius(RING_COUNT - 1, geom) + RING_SPACING * 0.9;
    var seamAngles = {};
    // Always draw the 4 cardinal seams so the sides are visually delineated
    // even when a side holds no segments yet.
    [45, 135, 225, 315].forEach(function (a) { seamAngles[a] = true; });
    for (var s = 0; s < segments.length; s++) {
      seamAngles[segments[s].range.start] = true;
      seamAngles[segments[s].range.end] = true;
    }
    Object.keys(seamAngles).forEach(function (key) {
      var a = parseFloat(key);
      var rad = a * Math.PI / 180;
      var x1 = geom.centerX + seamInner * Math.cos(rad);
      var y1 = geom.centerY + seamInner * Math.sin(rad);
      var x2 = geom.centerX + seamOuter * Math.cos(rad);
      var y2 = geom.centerY + seamOuter * Math.sin(rad);
      var line = document.createElementNS('http://www.w3.org/2000/svg', 'line');
      line.setAttribute('x1', x1); line.setAttribute('y1', y1);
      line.setAttribute('x2', x2); line.setAttribute('y2', y2);
      svg.appendChild(line);
    });

    document.getElementById('ship-canvas').insertBefore(svg, document.getElementById('ship-rect'));

    // Segment labels: one chip per segment at its midpoint angle. Each label
    // is placed in two passes so its INNER edge (toward the ship) clears the
    // rect by a consistent gap — single-pass placement-by-center leaves wide
    // labels crashing into the rect at near-cardinal directions.
    //
    // The forward (heading) segment intentionally has no segment-horizon
    // label — the floating heading chip up above the chart owns that role,
    // which is what gives the forward direction its chart-annotation status
    // instead of reading as just another segment.
    var SEGMENT_LABEL_GAP = 14; // px of visible gap between rect edge and label
    var canvasEl = document.getElementById('ship-canvas');
    for (var i = 0; i < segments.length; i++) {
      var seg = segments[i];
      if (seg.sector === SECTORS.FORWARD) continue;
      var midAngle = midpointAngle(seg.range);
      var rad2 = midAngle * Math.PI / 180;
      var cos = Math.cos(rad2), sin = Math.sin(rad2);
      // Distance from centre at which the ship's *bounding rectangle* ends in
      // this direction.
      var shipEdge = Math.min(
        Math.abs(geom.shipHalfWidth / (cos || 1e-6)),
        Math.abs(geom.shipHalfHeight / (sin || 1e-6))
      );

      var labEl = document.createElement('div');
      labEl.className = 'ship-sector-label';
      labEl.textContent = seg.label;
      labEl.title = seg.label;
      labEl.setAttribute('data-segment', seg.id);
      labEl.style.transform = 'translate(-50%, -50%)';
      // First-pass approximate position so we can measure dimensions.
      labEl.style.left = (geom.centerX + (shipEdge + 30) * cos) + 'px';
      labEl.style.top = (geom.centerY + (shipEdge + 30) * sin) + 'px';
      canvasEl.appendChild(labEl);

      // Project the label's bounding box onto the radial direction. That gives
      // the distance from its centre to its inner edge along the ray, so we
      // can push it out by exactly that much + gap to clear the rect.
      var lw = labEl.offsetWidth / 2;
      var lh = labEl.offsetHeight / 2;
      var projectedHalf = Math.abs(lw * cos) + Math.abs(lh * sin);
      var labR = shipEdge + SEGMENT_LABEL_GAP + projectedHalf;
      labEl.style.left = (geom.centerX + labR * cos) + 'px';
      labEl.style.top = (geom.centerY + labR * sin) + 'px';
    }
  }

  // =============================================================================
  // Zoom + pan (LIN-535)
  //
  // The space can get large and spread out, so the user needs to scale it and
  // move around freely. Zoom is a CSS transform on #ship-canvas (origin 0 0);
  // #ship-stage carries the scaled footprint so the scroll container has a real
  // extent to scroll over. Pan is drag-to-scroll on the page (desktop), on top
  // of the native touch scrolling that already pans on mobile.
  // =============================================================================

  var MIN_ZOOM = 0.3;
  var MAX_ZOOM = 2.5;
  // The first-paint fit (LIN-1221 F1) may need to zoom out below the interactive
  // MIN_ZOOM to show a large graph whole on a phone. Interactive +/- still clamp
  // to MIN_ZOOM; only the fit/reset path reaches this floor.
  var FIT_MIN_ZOOM = 0.15;
  var zoom = 1;

  // Push the current zoom into the DOM: stage gets the scaled footprint, canvas
  // gets the scale transform. Reads viewState.canvasSize (set in render()).
  function applyZoomTransform() {
    var stage = document.getElementById('ship-stage');
    var canvas = document.getElementById('ship-canvas');
    if (!stage || !canvas) return;
    var size = viewState.canvasSize || 0;
    var scaled = size * zoom;
    var page = document.querySelector('.ship-page');
    var vpW = page ? page.clientWidth : scaled;
    var vpH = page ? page.clientHeight : scaled;
    // Stage carries the scaled footprint, but never smaller than the viewport so
    // a fit-shrunk graph has room to centre rather than pin to the corner.
    stage.style.width = Math.max(scaled, vpW) + 'px';
    stage.style.height = Math.max(scaled, vpH) + 'px';
    // When the scaled graph is smaller than the viewport in an axis, the scroll
    // container can't centre it (scrollLeft/Top clamp at 0), which left the
    // fit-zoomed graph jammed into the top-left with a large void beside it
    // (LIN-1221 F1). Translate the canvas to centre it within the stage in that
    // axis. The offset is non-zero ONLY when there is no scroll room in the
    // axis, so the pan/zoom scroll math (which assumes transform-origin 0,0)
    // is untouched whenever the graph is actually scrollable.
    var offX = scaled < vpW ? (vpW - scaled) / 2 : 0;
    var offY = scaled < vpH ? (vpH - scaled) / 2 : 0;
    canvas.style.transform =
      'translate(' + offX + 'px, ' + offY + 'px) scale(' + zoom + ')';
    updateZoomLabel();
  }

  function updateZoomLabel() {
    var reset = document.getElementById('ship-zoom-reset');
    if (reset) reset.textContent = Math.round(zoom * 100) + '%';
  }

  // Set zoom, keeping the content point under (focalX, focalY) — viewport-
  // relative client coords — stationary. Omitting the focal zooms about the
  // viewport centre (used by the +/- buttons).
  function setZoom(target, focalX, focalY) {
    var page = document.querySelector('.ship-page');
    if (!page) return;
    var newZoom = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, target));
    if (Math.abs(newZoom - zoom) < 1e-4) return;
    var rect = page.getBoundingClientRect();
    var fx = (focalX === undefined) ? rect.width / 2 : focalX - rect.left;
    var fy = (focalY === undefined) ? rect.height / 2 : focalY - rect.top;
    var contentX = page.scrollLeft + fx;
    var contentY = page.scrollTop + fy;
    var ratio = newZoom / zoom;
    zoom = newZoom;
    applyZoomTransform();
    page.scrollLeft = contentX * ratio - fx;
    page.scrollTop = contentY * ratio - fy;
  }

  // Reset zoom to the first-paint FIT and recentre on the ship (LIN-1221 F1).
  // Reset-to-100% is no longer safe: on a phone 100% re-clips the graph the fit
  // was there to reveal, so "reset" returns to the same fit the page loaded at.
  // Assigns viewState.fitZoom directly (not via setZoom) so it can reach a fit
  // below the interactive MIN_ZOOM floor when the graph is large.
  function resetView() {
    var page = document.querySelector('.ship-page');
    zoom = viewState.fitZoom || 1;
    applyZoomTransform();
    if (page && viewState.geom) {
      page.scrollLeft = viewState.geom.centerX * zoom - page.clientWidth / 2;
      page.scrollTop = viewState.geom.centerY * zoom - page.clientHeight / 2;
    }
  }

  function wireZoomControl() {
    var inBtn = document.getElementById('ship-zoom-in');
    var outBtn = document.getElementById('ship-zoom-out');
    var resetBtn = document.getElementById('ship-zoom-reset');
    if (inBtn) inBtn.addEventListener('click', function () { setZoom(zoom * 1.2); });
    if (outBtn) outBtn.addEventListener('click', function () { setZoom(zoom / 1.2); });
    if (resetBtn) resetBtn.addEventListener('click', resetView);

    var page = document.querySelector('.ship-page');
    if (!page) return;
    // Pinch on a trackpad / ctrl+wheel zooms; a plain wheel keeps native pan.
    page.addEventListener('wheel', function (e) {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom(zoom * Math.exp(-e.deltaY * 0.01), e.clientX, e.clientY);
    }, { passive: false });
  }

  // Drag-to-pan for pointer devices. Native touch scrolling already pans on
  // mobile, so this targets mouse drag in empty space; drags that start on a
  // card or a control are ignored so clicks/selects still work.
  function wirePan() {
    var page = document.querySelector('.ship-page');
    if (!page) return;
    var dragging = false, startX = 0, startY = 0, startL = 0, startT = 0;
    var IGNORE = '.swim-box, .ship-heading-control, .ship-mode-control, .ship-backlog-control, .ship-zoom-control, .swim-popover';

    page.addEventListener('mousedown', function (e) {
      if (e.button !== 0) return;
      if (e.target.closest(IGNORE)) return;
      dragging = true;
      startX = e.clientX; startY = e.clientY;
      startL = page.scrollLeft; startT = page.scrollTop;
      page.classList.add('ship-panning');
    });
    window.addEventListener('mousemove', function (e) {
      if (!dragging) return;
      page.scrollLeft = startL - (e.clientX - startX);
      page.scrollTop = startT - (e.clientY - startY);
    });
    window.addEventListener('mouseup', function () {
      if (!dragging) return;
      dragging = false;
      page.classList.remove('ship-panning');
    });
  }

  // =============================================================================
  // Popover (adapted from swim.js)
  // =============================================================================

  function findIssue(id) {
    var data = window.__SHIP_DATA__ || { issues: [] };
    for (var i = 0; i < data.issues.length; i++) {
      if (data.issues[i].id === id) return data.issues[i];
    }
    return null;
  }

  function openPopover(card, anchorEl) {
    var pop = document.getElementById('ship-popover');
    // Lift the focused card above its neighbours for as long as it's open, so a
    // card that landed underneath another stays fully visible while inspected.
    var prevActive = document.querySelector('.swim-box.ship-active');
    if (prevActive) prevActive.classList.remove('ship-active');
    if (anchorEl) anchorEl.classList.add('ship-active');

    document.getElementById('ship-popover-id').textContent = card.identifier || '';
    document.getElementById('ship-popover-id').href = card.url || '#';
    document.getElementById('ship-popover-title').textContent = card.title || '';

    var meta = [];
    if (card.stateName) meta.push(card.stateName);
    if (card.projectName) meta.push(card.projectName);
    if (card.assignee) meta.push(card.assignee);
    if (card.labels && card.labels.length) meta.push(card.labels.join(', '));
    document.getElementById('ship-popover-meta').textContent = meta.join(' · ');

    document.getElementById('ship-popover-desc').textContent =
      (card.description || '').slice(0, 320);

    var link = document.getElementById('ship-popover-link');
    if (card.url) { link.href = card.url; link.style.display = ''; }
    else link.style.display = 'none';

    // Second destination: open the task in the swipe view. Needs the workspace
    // urlKey (absent on the landing/preview render) and an identifier.
    var swipe = document.getElementById('ship-popover-swipe');
    if (swipe) {
      var data = window.__SHIP_DATA__ || {};
      if (data.urlKey && card.identifier) {
        swipe.href = '/workspace/' + encodeURIComponent(data.urlKey) +
          '/swipe/' + encodeURIComponent(card.identifier);
        swipe.style.display = '';
      } else {
        swipe.style.display = 'none';
      }
    }

    pop.classList.remove('hidden');

    // Position near the click, kept on-screen
    var rect = anchorEl.getBoundingClientRect();
    var popRect = pop.getBoundingClientRect();
    var left = rect.right + 12;
    var top = rect.top;
    if (left + popRect.width > window.innerWidth - 8) {
      left = Math.max(8, rect.left - popRect.width - 12);
    }
    if (top + popRect.height > window.innerHeight - 8) {
      top = Math.max(8, window.innerHeight - popRect.height - 8);
    }
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function closePopover() {
    document.getElementById('ship-popover').classList.add('hidden');
    var active = document.querySelector('.swim-box.ship-active');
    if (active) active.classList.remove('ship-active');
  }

  function wirePopover() {
    document.addEventListener('click', function (e) {
      var box = e.target.closest('.swim-box');
      if (box) {
        var id = box.getAttribute('data-issue-id');
        var card = findIssue(id);
        if (card) {
          e.preventDefault();
          e.stopPropagation();
          openPopover(card, box);
        }
        return;
      }
      var pop = document.getElementById('ship-popover');
      if (pop && !pop.contains(e.target)) closePopover();
    });

    var closeBtn = document.getElementById('ship-popover-close');
    if (closeBtn) closeBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      closePopover();
    });
  }

  // =============================================================================
  // Canvas-offset fact (LIN-1221 F2; LIN-4564)
  //
  // The ONE fact three consumers need is where the canvas starts in the
  // viewport: its TOP (everything consumed above it: on the frame, the main's
  // padding and the page's h1, plus the phone band below 760px) and its LEFT
  // (the frame's rail at 1280, the page gutter on a phone). That drives
  // `.ship-page`'s height (`100vh - top`), the fixed mode/backlog/zoom control
  // offsets (they must clear the h1 above and the rail beside), and — via
  // `.ship-page` clientHeight — F1's fit `availH`. It used to be triplicated as
  // stale `56px` / `68px` / `6rem` constants (the live LIN-984 collision), then
  // measured off the old bar's bottom edge; LIN-4564 measures the canvas itself,
  // so no chrome's shape is assumed. Exposed as `--ship-top` / `--ship-left` /
  // `--ship-right` (the canvas's right edge, for the backlog control);
  // the CSS drives everything off those variables.
  // =============================================================================
  function measureCanvasOffset() {
    var pageEl = document.querySelector('.ship-page');
    if (!pageEl) return;
    // Measured at the top of the document, so a page scrolled to its footer does not shrink the canvas.
    var rect = pageEl.getBoundingClientRect();
    var top = Math.round(rect.top + window.scrollY);
    var left = Math.round(rect.left + window.scrollX);
    var right = Math.round(document.documentElement.clientWidth - rect.right);
    if (top > 0) document.documentElement.style.setProperty('--ship-top', top + 'px');
    if (left >= 0) document.documentElement.style.setProperty('--ship-left', left + 'px');
    if (right >= 0) document.documentElement.style.setProperty('--ship-right', right + 'px');
  }

  // =============================================================================
  // Init
  // =============================================================================

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  function init() {
    // Measure the canvas offset BEFORE the first render so `.ship-page` clientHeight
    // (F1's fit availH) already reflects the corrected `100vh - top` height.
    measureCanvasOffset();
    render();
    wirePopover();
    wireHeadingControl();
    wireModeControl();
    wireBacklogControl();
    wireZoomControl();
    wirePan();

    // Keep the canvas-offset fact current on viewport changes (a resize or
    // orientation flip can cross the frame's drawer width or rewrap the h1).
    // Re-measuring updates `.ship-page` height
    // and the control offsets; the live zoom is intentionally left untouched so a
    // resize doesn't yank the user's current zoom out from under them.
    var resizeTimer = null;
    window.addEventListener('resize', function () {
      if (resizeTimer) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(measureCanvasOffset, 150);
    });
  }

  // Test-only seam (inert in the browser, where `module` is undefined): expose the
  // pure layout helpers so the live/mirror structural-parity test
  // (tests/unit/ship-layout-parity.test.js) can diff this file's buildSegments /
  // computeProximityRings / computeShipReachableIds against lib/ship-layout.js's
  // over shared fixtures. Not part of the page's runtime contract.
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      buildSegments: buildSegments,
      computeProximityRings: computeProximityRings,
      computeShipReachableIds: computeShipReachableIds
    };
  }
})();
