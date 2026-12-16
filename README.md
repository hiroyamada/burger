# 🍔 Drive-Thru Voice Order (Ember & Bun)

**▶ [Watch the demo](https://www.loom.com/share/5ad71198fdc744bdbdd711f1a4836c91)** (Loom video)

Order burgers by talking, as at a drive-thru speaker. Speech is recognised live (Soniox, or Chrome's Web Speech API) and the order on screen updates while you talk: quantities, sizes, "actually make that a large", swaps, cancels, and "that's it" to finish.

The language understanding is TypeSafe **Jev** (`systemOne` choice/noul questions). The interesting part is *how* to estimate an order from a half-finished, noisy transcript, so the app has **five selectable approaches** (`naive`, `questions_decomp`, `minimum_state`, `lean_state`, `questions_lean_state`) and an offline eval that compares them.

The menu is fictional: 53 items in `data/menu.json`. Sizes are separate items (`fries_s`, `fries_m`, `fries_l`); an item named without a size is Medium.

![desktop](screenshots/ui-desktop.png)

## Run it

Node 22+.

```
npm install
cp .env.example .env        # TYPESAFE_API_KEY, and SONIOX_API_KEY for Soniox
npm start                   # http://localhost:3001
```

- `npm run dev` uses a fake model (`JEV_MOCK=1`) for wiring checks only.
- Without `SONIOX_API_KEY` the browser uses Chrome's Web Speech API. `?debug=1` shows a dev panel.
- `PUBLIC=1` turns on rate limits and a daily budget (`src/limits.ts`) and stops saving logs. See `.env.example`.
- `npm test`, `npm run typecheck`.

## Eval

```
npx tsx scripts/eval-recorded.ts --estimator lean_state --split all   # recorded sessions; or questions_lean_state
npm run eval:all                                                  # typed dev + holdout, writes logs/eval/latest.json
```

Jev responses are cached in `.cache/`, so re-runs are free; `--no-cache` forces live calls. The recorded sessions are `data/recorded/*.json` (Soniox message streams with word timing; expected orders in `checkpoints.json`). The audio is not in the repo. The Eval page (`/eval.html`) only reads `latest.json`, so the browser can never start a paid run.

## Layout

```
data/        menu, typed test sets, recorded/ sessions and checkpoints
public/      UI (index.html, eval.html) and the client engines (lean_state.js, minimum_state.js, pipeline.js)
src/         server, one file per estimator, candidates.ts, replay.ts (eval simulator), eval*.ts
scripts/     eval-all.ts, eval-recorded.ts, gen-timed-synth.ts
test/        unit tests
```

## Not done

- Modifiers ("no pickles", "make it a combo") need an attribute layer on order lines.
- Off-menu or ambiguous wording still maps to a menu item; it should be flagged and asked about.
- All 32 recorded sessions are one speaker; a larger holdout and more voices are needed.
- No spoken readback, tax or POS hand-off.
