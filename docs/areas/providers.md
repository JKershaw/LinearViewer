## Lessons

- A Jira description is read with `adfToMarkdown` and written with `markdownToAdf`, one codec each
  way (`lib/providers/jira/index.js`). It reads back as the codec's rendering, not the bytes sent
  (`*this*` comes back `_this_`), so never treat a Jira description as byte-exact words: the person's
  words are the task's `asked`. The retired `harbour.asAsked` entity property stays on older issues;
  nothing reads it. (LIN-4450, LIN-4502.)
- Compare renderings, never ADF. Jira stamps `localId` and similar attributes on ordinary saves,
  and `adfToMarkdown` ignores them, so a hash of the ADF reads every human save as an edit. (LIN-4450.)
- The Jira fake proves only the provider's own logic. It stores whatever it is handed and
  never normalises ADF, so it cannot show what live Jira keeps. A claim about live behaviour
  needs a live check. (LIN-4450.)
- A field `_toCanonicalIssue` reads must also be in `JIRA_ISSUE_FIELDS`: a JQL search returns only
  the fields it asks for. The Jira fake's searches now answer the same way, so a test seeding a field
  the search does not request sees it absent. (LIN-4641, `lib/providers/jira/fake-client.js` `searchResultIssue`.)
- A provider that sets `priorityLabel` reads the names from `PRIORITY_LABELS` in
  `lib/providers/models.js`, the same copy Home and the edit forms read. Do not add another list.
  A provider with its own priority scale maps onto the 0-4 number, and the name follows from it.
  (LIN-4641, `jiraPriorityToHarbour`.)
- A Jira create chooses the epic field from its own project's create screen, never from the
  tenant's field list. `parent` if the screen lists it, else Epic Link if it does; a screen with
  neither is refused 422 before the create. A field that exists on the tenant can still be absent
  from this screen, and writing it there is a 400 after the issue is half-filed. (LIN-4451,
  `lib/providers/jira/index.js` `_epicCreateField`.)
- The create metadata is read fresh on every create, with no cache. It is filtered by the
  caller's own permissions, and a cache keyed on the site cannot tell two callers apart. Creates
  are infrequent, so the round trips cost little. (LIN-4451, `createIssue` in the same file.)
- A create that fails after the issue exists is a PartialWriteError telling the caller not to
  retry. A retry would file a duplicate. A failed confirmation re-read is where this applies. Every create lane (proxy, session, feedback) maps it through
  `lib/partial-write-error.js` `partialWriteEnvelope`: `retryable:false`, answered 500. A lane
  that does not map it answers a bare 500 that hides the landed issue. (LIN-4451, LIN-4452.)
- A comment's author is the provider's tracker user id, mapped onto the comment as `authorId` on list and create (Linear
  `user.id`, GitHub `user.id`, Jira `author.accountId`); for a comment typed in the tracker, lib/comment-ingest.js
  matches it to a person's `trackerUserId`. A comment Harbour posts is settled at the post, from the credential that
  sent it, never from this id (LIN-4548). A provider with no author id leaves it null, and its comments are never a
  person's. (LIN-4535.)
- A provider whose comment create takes a client-chosen id declares `clientCommentIds` (Linear, checked by introspecting
  `CommentCreateInput`). Harbour then records the id in the ledger before it posts, so a lost record can never let the
  ingest re-decide its author from the tracker (lib/harbour-comment-post.js, which settles it at the post from the
  sending credential, LIN-4548). Check the tracker's schema before declaring it. (LIN-4535.)
- The dispatch seat reads the ticket's comments through the provider (lib/dispatch-factory.js). A test that dispatches
  with a Linear token other than the hermetic one must install the transport (`setLinearFetchImpl`, lib/linear-fetch.js),
  or the read reaches api.linear.app and the hermetic watcher fails CI. (LIN-4535.)
- The real Jira client throws `status: 404` for a missing issue; the fake returns null. A provider read whose
  route answers `404 Issue not found` on null catches that 404 and returns null (`_getIssueOrNull` in
  `lib/providers/jira/index.js`), and its test drives a throwing stub, since the fake alone passes either way. (LIN-4645.)
- A relation's `type` reads source to target in both lists (Linear's model): "B blocks A" is an inverse `blocks` on A
  with `issue: B`. So a Jira link takes its type's OUTWARD phrase on either side, never the inward one, which would
  reverse it on an inverse relation (the LIN-4645 plan's own example did). `jiraIssueLinks` in
  `lib/providers/jira/index.js` is the one mapper. (LIN-4645.)
- A Jira read narrowed to one person after the fact misses their older tasks: the site-wide passes keep only the newest
  200. `_epicsForProjects` adds a `mine` pass (`assignee = currentUser()`, open only) so their own are read in full. A
  cut pass is named in `cappedTiers`, a thrown one in `failedTiers`, never both; read the cap off the raw array before
  any map (`lib/providers/jira/index.js`). (LIN-4657.)
- A test stub that routes Jira passes by JQL substring must test `assignee = currentUser()` first: the `mine` JQL
  carries `statusCategory != "Done"`, which misses `statusCategory = "Done"` only by its `!`, and a looser match would
  answer it as the done pass (`tests/unit/lin-4657-jira-own-tasks.test.js` `routingStub`). (LIN-4657.)
- Jira "Me" is the stored sign-in name, offered only when it exists, never `viewer()` (the credential holder's):
  `canFilterByMeFor`, `server.js`. (LIN-4644.)
- A Jira status maps in one place, `jiraStatusToType` (`lib/providers/jira/index.js`): category first, refined only
  within it by the status name and the resolution. The issue read, completedAt and `states()` all call it. Backlog and
  canceled words live once, in `lib/providers/status-words.js`. (LIN-4642.)
- A context field a prompt prints comes from the provider's own read. A hard-coded `[]` or `null` in
  `fetchIssueContext` is a missing read: Jira's parent title, epic, siblings and attachments were absent
  from every Jira prompt (`lib/providers/jira/index.js`). (LIN-4667.)
