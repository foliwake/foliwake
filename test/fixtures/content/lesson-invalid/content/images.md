---
id: images
path: /images
title: images
---

# images

```component
name: lesson
lessonId: l1
steps:
  - id: s1
    title: Missing
    body: Text.
    image:
      src: ./images/missing.png
      alt: Missing
  - id: s2
    title: Absolute
    body: Text.
    image:
      src: /images/road.jpg
      alt: Absolute
  - id: s3
    title: Outside
    body: Text.
    image:
      src: ../../secrets.jpg
      alt: Outside
  - id: s4
    title: No alt
    body: Text.
    image:
      src: ./images/road.jpg
```
