# Third-party notices

Parts of the training-plan logic adapt material from these MIT-licensed projects.

## endurance-coach-skill

https://github.com/shiv19/endurance-coach-skill (commit ca68eb3)

Used for: plan rules in `server/planRules.ts` (weekly volume increase by athlete foundation, long-run progression,
recovery-week cadence and depth, taper length and race-day form by event, spacing of quality sessions, fitness
ramp limits), the athlete assessment in `server/assessment.ts` (foundation vs current form, inferred long-run day),
the session types and race-day pacing and fueling guidance in `server/planGenerator.ts`.

```
MIT License

Original work Copyright (c) 2025 Felix Rieseberg
Modifications and independent development Copyright (c) 2025-2026 Shiva Prasad

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## garmin-ai-coach

https://github.com/leonzzz435/garmin-ai-coach (commit 54a6494)

Used for: the prompt layout of plan generation (role, goal, principles and final checklist; task, constraints,
inputs and output), the per-workout "if tired" alternative, "refine, don't restart" when adjusting upcoming
weeks, and the signals/evidence/implications/uncertainty layout of the weekly review.

```
MIT License

Copyright (c) 2024 Zett

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
