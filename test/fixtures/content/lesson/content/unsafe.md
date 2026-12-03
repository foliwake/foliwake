---
id: unsafe
path: /unsafe
title: Unsafe text
---

# Unsafe text

```component
name: lesson
lessonId: unsafe_text
steps:
  - id: s1
    title: "<script>alert(1)</script>"
    body: "&lt;b&gt;escaped&lt;/b&gt; text"
    question:
      id: q1
      prompt: '" onerror="alert(1)'
      setup: "**not bold** [x](javascript:alert(1))"
      options:
        - id: o1
          text: "<img src=x onerror=alert(1)>"
          feedback: "</dd><script>x</script>"
        - id: o2
          text: Plain
      correct: o2
      feedback: "<b>shared</b>"
```
