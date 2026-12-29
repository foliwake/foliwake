# Older page forms

This page is for people whose site has pages in one of two older forms. For a new page, use the
[blocks of the site](/guide/writing-content#site-blocks).

Both forms need a frontend that has the components they name. A new project does not have them, and its check answers
with `CODE_COMPONENT_NOT_DECLARED`.

## Components in a fence {#component-fences}

A component is a fenced code block with the word `component`. Its data is YAML:

````md
---
id: questions
path: /questions
title: Questions
---

# Questions

Write prose and [link to another page](/help).

```component
name: accordion
items:
  - title: When do edits go live?
    answer: When you explicitly publish this page.
```
````

`foliwake page check` also checks the data of each component.

## Two built-in blocks (`blocks-v1`) {#readable-blocks-prototype}

An older, smaller form knows two blocks, `question` and `hero`. A page opts in with `authoring: blocks-v1`. For new
pages use the [blocks of the site](/guide/writing-content#site-blocks).

```markdown
---
id: practice
path: /practice
title: Watering practice
lang: en
authoring: blocks-v1
---
# Watering practice

Read the question, then choose an answer.

:::question

## Which tools suit watering the bed?

- [ ] Small can only
- [x] Small can and hose
- [ ] All small cans
- [ ] Hose only

> The hose reaches the whole bed; the can waters close by.

:::

Ordinary page content continues here.
```

This form also has `:::hero` with a level-two heading, an optional description paragraph and an optional image. It produces the same HTML as the YAML `hero` [fence](#component-fences):

```markdown
:::hero

## Learn to water

Short lessons and clear explanations.

![A garden bed at dusk.](./images/road.jpg)

:::
```

It does not support other block names or section containers. Fields are plain text: unsupported formatting is an error, not silently removed. Questions have exactly one correct answer, at least two answers and a required explanation. Their interface text ("Answer and explanation", "Correct answer") is English, Russian or Georgian, chosen from the page `lang`; a page without `lang` uses the site shell language, English. Any other language on a page with a question is an error rather than a silent fallback. Their frontend must declare and provide the question component.

Markers need their own lines, with blank lines around the enclosed content. A normal Markdown viewer shows the markers and the answer key; use Foliwake’s local preview to see the interactive card. Correct answers are delivered to the browser: this is practice content, not secure examination scoring. See [current limitations](/reference/limitations).

## `blocks-v2` {#blocks-v2}

A page with `authoring: blocks-v2` uses the blocks of the site like a new page, but it has no sections: a line `---`
draws a horizontal rule there. In `blocks-v3` a line that is exactly `---`,
with a blank line above it, starts a section instead; `***` still draws a rule.
