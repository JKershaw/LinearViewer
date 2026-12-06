# tests/fixtures/eval-sample/

A small committed sample for the eval harness's tests (LIN-4763), outside the recorded corpus under
`scripts/eval/fixtures/`, which stays in the workshop and is not in the public tree.

- `recommend/closeout-review.json` is a copy of the corpus's deliberately synthetic close-out workspace (LIN-812): four
  childless leaves, no real ticket text.
- `recommend-records/closeout-review.json` is its authored records sidecar (LIN-4518): the two FIX-812 approvals.

`scripts/eval/eval-dense.test.mjs` and `tests/unit/lin-4518-eval-records.test.js` run on it in both trees. The corpus
counts are pinned in the workshop (`tests/unit/workshop/eval-dense-corpus.test.js`,
`tests/unit/workshop/lin-4518-eval-records-corpus.test.js`).
