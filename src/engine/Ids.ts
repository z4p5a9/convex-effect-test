/**
 * Deterministic document id generation, PLAN.md §2.2: `ctx.db.id()` draws from
 * a per-attempt seeded stream, so a mutation attempt is replayable. The seed is
 * the attempt's transaction id.
 */

const GOLDEN_GAMMA = 0x9e3779b97f4a7c15n;
const MASK_64 = 0xffffffffffffffffn;

function splitmix64(state: bigint): { value: bigint; state: bigint } {
  const next = (state + GOLDEN_GAMMA) & MASK_64;
  let z = next;
  z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK_64;
  z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK_64;
  z = z ^ (z >> 31n);
  return { value: z, state: next };
}

/** Returns a function producing 16-byte ids as 32 hex characters, deterministically from the seed. */
export function makeIdStream(seed: bigint): () => string {
  let state = (seed ^ 0x6a09e667f3bcc908n) & MASK_64;

  return () => {
    const first = splitmix64(state);
    const second = splitmix64(first.state);
    state = second.state;

    const high = first.value.toString(16).padStart(16, "0");
    const low = second.value.toString(16).padStart(16, "0");
    return high + low;
  };
}
