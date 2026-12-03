# Wiring

Area notes for `wiring` in the registry. Format and rules: README.md.

## Lessons

- A ticket's task is made through one seam, built once in `server.js` (`taskForTicketAt`, LIN-4501) over the checked
  writer (`lib/records/writes.js` `taskOfTicket`) with `askedOf` (`lib/asked-of.js`). The dispatch seat and the take
  fallback share it. A new place that needs a ticket's task calls it; it does not build another `createRecordWrites`,
  which would be one more wiring of the pipeline with its own `askedText`. The first writer of `asked` decides it for good.
- A new top-level `const` in `server.js` built from a factory needs a row in `tests/fixtures/key-state-census.json`
  (`tests/unit/key-state-census.test.js`). A local run of the area's own tests misses it; run the census too.
- Changing how a `server.js` route calls a helper breaks source pins far from the route: LIN-4643 changed the
  `resolveAssigneeSelection` call and missed `tests/unit/lin-4119-backlog-page.test.js` until CI. Grep `tests/unit` for
  the old call text before pushing. Route handlers run in vm sandboxes (`tests/unit/lin-2006-refresh-truncation.test.js`,
  `tests/unit/lin-2550-assignee-label-tracks-applied-filter.test.js`) need a stub for each new helper the route calls.
