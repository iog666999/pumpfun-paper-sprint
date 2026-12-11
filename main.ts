// Pump.fun 6h Paper Sprint bot: the grader runs `node /bot/main.ts`.
// Strategy lives in strategy.ts; the SDK shim is the kit's sdk/ts/makefun-bot.ts,
// vendored byte for byte.

import { runBot } from './vendor/makefun-bot.ts';
import { createStrategy } from './strategy.ts';

await runBot(createStrategy());
