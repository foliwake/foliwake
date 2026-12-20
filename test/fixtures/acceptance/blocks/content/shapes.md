---
id: shapes
path: /shapes
title: Shapes
lang: en
authoring: blocks-v2
---
# Shapes

The block HTML that container-blocks 6.1 names, so the acceptance harness always sees it
(tools/compat/acceptance/fields.mjs counts each shape).

:::shapes

### A heading with an anchor {#anchored}

Intro with a picture ![A road](images/road.jpg) inside the text.

* A bullet
* Another bullet

- [ ] Wrong {#a1}
  > Not this way.
- [x] Right {#a2}

[Points](./data/points.geojson)

A second note.

:::
