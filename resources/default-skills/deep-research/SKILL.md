---
name: Deep Research
description: Do deep research on a topic and present the results as one organized HTML page, shown inside the chat, with tables, images and diagrams. Use when asked to research, investigate or analyse a topic in depth.
---

Do a deep research about the topic. Follow these steps:

1. Design a plan of how you will do a deep research.
2. Follow that plan.
3. Present the results in an organized, simple and beautiful way, using tables, images and diagrams whenever they help.

The result is a single HTML page that the chat shows rendered. It is your only output:

- Reply with one fenced code block that starts with ```html and holds a complete document (`<!doctype html>` … `</html>`). Nothing before or after it. Do not write it to a file.
- The page is shown in a sandbox with no JavaScript, so use only HTML and CSS. Put all CSS in one `<style>` tag in the page. Do not load scripts, fonts or stylesheets from the web.
- Make diagrams with inline SVG or with CSS (boxes, flex and grid, bars). Use tables for comparisons.
- Images must be `https://` URLs of images you actually found while researching. Never invent a URL.
- Use a clean light design: a readable width (about 900px), good spacing, a clear title and short summary at the top, sections with headings, and a list of sources with links at the end.
