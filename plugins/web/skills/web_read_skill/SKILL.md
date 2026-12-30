# Read an open page

- Copy the source ID of an opened page in this request into `source`.
- For text, use an inclusive line range. `start` defaults to 1. Omitting `end`
  reads as far as the output limit permits.
- For links, pass `linkStart` instead of the line range. The first link is 1.
- Continue from the next position shown when more text or links are needed.
