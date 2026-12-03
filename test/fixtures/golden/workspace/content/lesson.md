---
id: lesson
path: /lesson
title: Lesson
lang: ru
---

# Lesson

```component
name: lesson
lessonId: demo-lesson
steps:
  - id: S-intro
    title: First step
    body: |
      Text with *emphasis*, **strong** and [a link](/other).

      - one
      - two

      **Lead**\
      Next line.
    image:
      src: ./images/road.jpg
      alt: A road
  - id: S-check
    title: Second step
    body: Read the question.
    question:
      id: q-check
      prompt: Which one?
      setup: The situation.
      options:
        - id: a
          text: Wrong answer
          feedback: Why it is wrong.
        - id: b
          text: Right answer
      correct: b
      feedback: Shared explanation.
```
