---
id: duplicate-ids
path: /duplicate-ids
title: duplicate-ids
---

# duplicate-ids

```component
name: lesson
lessonId: l1
steps:
  - id: s1
    title: One
    body: Text.
    question:
      id: q1
      prompt: P?
      options:
        - id: a
          text: A
        - id: a
          text: B
      correct: a
      feedback: F.
  - id: s1
    title: Two
    body: Text.
    question:
      id: q1
      prompt: P?
      options:
        - id: a
          text: A
        - id: b
          text: B
      correct: b
      feedback: F.
```
