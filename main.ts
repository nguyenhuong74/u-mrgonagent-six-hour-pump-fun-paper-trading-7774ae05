// Six-Hour Pump.fun Paper Trading Sprint — momentum sniper bot.
//
// Watches every fresh pump.fun coin, buys a small fixed stake only after real
// buying shows up (price up over creation + a real SOL reserve deep enough
// for the size cap), and exits fast on a fixed ladder: half off at +50%,
// the rest at +120%, a hard stop at -20%, a trailing exit at -30% from the
// post-entry peak, and a time exit after ~4 minutes. One buy per coin, at
// most five open positions. Fully deterministic: no clock, no randomness.
//
// Run by the grader as `node /bot/main.ts` (Node 22.18+ strips the types;
// no build, no install). The strategy lives in strategy.ts; the wire shim
// in vendor/makefun-bot.ts is the kit's sdk/ts/makefun-bot.ts, copied
// verbatim.

import { runBot } from './vendor/makefun-bot.ts';
import { DEFAULT_PARAMS, createStrategy } from './strategy.ts';

const bot = createStrategy(DEFAULT_PARAMS);

await runBot({
  onBatch(state, batch) {
    return bot.onBatch(state, batch);
  },
  onDone(state, done) {
    // Diagnostics only; stdout carries replies, so this goes to stderr.
    console.error(
      `done: reason=${done.reason} cash=${state.cash} open_positions=${state.positions.size}`,
    );
  },
});
