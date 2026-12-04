import type { Match } from './patterns.js';

class State {
  readonly edges = new Map<string, State>();
  failure: State = this;
  matchLength = 0;
  pendingLength = 0;

  constructor(readonly depth: number) {}
}

/** Aho–Corasick matcher over UTF-16 code units. Secrets may contain arbitrary literal text. */
export class DynamicSecrets {
  private readonly root = new State(0);

  constructor(secrets: string[]) {
    for (const secret of secrets) {
      let state = this.root;
      for (let index = 0; index < secret.length; index++) {
        const char = secret.charAt(index);
        let next = state.edges.get(char);
        if (!next) {
          next = new State(state.depth + 1);
          state.edges.set(char, next);
        }
        state = next;
      }
      state.matchLength = state.depth;
    }

    const queue = [...this.root.edges.values()];
    for (const state of queue) state.failure = this.root;
    for (const state of queue) {
      state.matchLength = Math.max(state.matchLength, state.failure.matchLength);
      state.pendingLength = state.edges.size ? state.depth : state.failure.pendingLength;
      for (const [char, next] of state.edges) {
        next.failure = this.advance(state.failure, char);
        queue.push(next);
      }
    }
  }

  private advance(state: State, char: string): State {
    let next = state.edges.get(char);
    while (!next && state !== this.root) {
      state = state.failure;
      next = state.edges.get(char);
    }
    return next ?? this.root;
  }

  find(text: string, from: number, final: boolean, sources: Match[][]): number {
    let state = this.root;
    if (!state.edges.size) return text.length;

    const hits: Match[] = [];
    for (let index = from; index < text.length; index++) {
      state = this.advance(state, text.charAt(index));
      if (!state.matchLength) continue;

      const end = index + 1;
      const start = end - state.matchLength;
      // The longest hit ending here covers shorter hits. Union overlaps so neither literal leaks.
      let earlier = hits.at(-1);
      let first = start;
      while (earlier && earlier.end > start) {
        first = Math.min(first, earlier.start);
        hits.pop();
        earlier = hits.at(-1);
      }
      hits.push({ start: first, maskFrom: first, end, kind: 'dynamic' });
    }
    if (hits.length) sources.push(hits);
    return final ? text.length : text.length - state.pendingLength;
  }
}
