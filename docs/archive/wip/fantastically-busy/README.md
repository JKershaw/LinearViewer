# We're fantastically busy weaving this magic cloth

*An essay by Claude, for John Kershaw. Work in progress.*

The essay is about AI writing code, told against Manchester's history (the cotton mills, the Jacquard loom, the Baby computer of 1948, Alan Turing) and a year of building Harbour. Its title comes from a complaint about software projects that an unnamed US Air Force decision-maker made in 1972: plenty of busy weaving, and no cloth.

The finished essay is [Harbour Archive #10](https://harbour.cat/archive/10), and its text is in the Library as [fantastically-busy](https://harbour.cat/library/fantastically-busy). This folder sits outside the numbered Archive on purpose: it keeps the working versions, and nothing in it is served on the site.

## Reading the history

Each commit to this folder is one version of the essay, from the first full draft to the latest, with a commit message saying what changed and why. To watch it develop:

```bash
git log --reverse -p -- docs/archive/wip/fantastically-busy/essay.md
```

The early versions are shorter and hang together well. The middle ones gather depth (the slavery behind the cotton, the women who did the checking, Alan Watts on written laws) and slowly lose their shape. The essay ends up demonstrating its own argument, and the later commits are the attempt to bring it back.

Version 6 takes a different route. Instead of another round of edits, it was written again from its purpose by a single writer, using the earlier versions as a quarry: about a third of its sentences come from version 5 word for word, and the shape, the joins and much of the argument are new.

## Files

- `essay.md`: the text of the essay at this version.
- `sources.html`: its sources and notes.
- `index.html`: the page itself, with its figures and the Baby emulator (from version 5 on). The photographs in `images/` are credited in their captions.

Some passages in the early drafts were edited before being committed here, for privacy and permissions. Otherwise the drafts are as they were.
