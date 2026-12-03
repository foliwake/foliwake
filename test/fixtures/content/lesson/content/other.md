---
id: other
path: /other
title: Other
---

# Other

```component
name: lesson
lessonId: demo-lesson
steps:
  - id: S-intro
    title: Same lesson, second instance
    body: Instance two.
    question:
      id: q-check
      prompt: Which one?
      options:
        - id: a
          text: Wrong answer
        - id: b
          text: Right answer
      correct: b
      feedback: Shared explanation.
```

```component
name: accordion
items:
  - title: Still an accordion
    answer: Yes.
```
