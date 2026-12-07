/**
 * Streaming helpers: SSE line parsing and thinking-tag extraction.
 *
 * Kept separate from proxy.js so they can be unit-tested without network.
 */

const { StringDecoder } = require('string_decoder');

// Tags some models use to wrap their reasoning inside `content`.
const THINKING_TAGS = [
  { open: '<think>', close: '</think>' },
  { open: '<thought>', close: '</thought>' },
];

/**
 * Moves a leading <think>…</think> / <thought>…</thought> block out of the
 * content and into reasoning. Works on streamed text: tags may be split
 * across chunks.
 *
 * Only a block at the very start of the answer (leading whitespace allowed)
 * is treated as reasoning. A tag in the middle of the answer is left alone,
 * so text that merely talks about these tags (docs, code) is not mangled.
 */
class ThinkingExtractor {
  constructor() {
    this.mode = 'start'; // start | thinking | content
    this.buffer = '';
    this.tag = null;
    this.trimNextContent = false;
  }

  /** @returns {{type: 'thinking'|'content', content: string}[]} */
  processChunk(text) {
    if (!text) return [];
    if (this.mode === 'content') return this._content(text);

    this.buffer += text;
    const out = [];

    if (this.mode === 'start') {
      const trimmed = this.buffer.replace(/^\s+/, '');
      if (!trimmed) return out; // only whitespace so far; wait
      const tag = THINKING_TAGS.find(t => trimmed.startsWith(t.open));
      if (tag) {
        this.tag = tag;
        this.mode = 'thinking';
        this.buffer = trimmed.slice(tag.open.length);
      } else if (THINKING_TAGS.some(t => t.open.startsWith(trimmed))) {
        return out; // could still become an opening tag; wait for more
      } else {
        this.mode = 'content';
        const all = this.buffer;
        this.buffer = '';
        return this._content(all);
      }
    }

    // mode === 'thinking'
    const closeIdx = this.buffer.indexOf(this.tag.close);
    if (closeIdx !== -1) {
      const thought = this.buffer.slice(0, closeIdx);
      const rest = this.buffer.slice(closeIdx + this.tag.close.length);
      this.buffer = '';
      this.mode = 'content';
      this.trimNextContent = true;
      if (thought) out.push({ type: 'thinking', content: thought });
      out.push(...this._content(rest));
      return out;
    }
    // Hold back a possible partial closing tag at the end of the buffer.
    const keep = partialSuffixLength(this.buffer, this.tag.close);
    const emit = this.buffer.slice(0, this.buffer.length - keep);
    this.buffer = this.buffer.slice(this.buffer.length - keep);
    if (emit) out.push({ type: 'thinking', content: emit });
    return out;
  }

  _content(text) {
    if (this.trimNextContent) {
      text = text.replace(/^\s+/, '');
      if (!text) return [];
      this.trimNextContent = false;
    }
    return text ? [{ type: 'content', content: text }] : [];
  }

  flush() {
    const rest = this.buffer;
    this.buffer = '';
    if (!rest) return [];
    if (this.mode === 'thinking') return [{ type: 'thinking', content: rest }];
    this.mode = 'content';
    return this._content(rest);
  }
}

function partialSuffixLength(text, tag) {
  for (let i = Math.min(text.length, tag.length - 1); i > 0; i--) {
    if (tag.startsWith(text.slice(text.length - i))) return i;
  }
  return 0;
}

/**
 * Splits raw upstream bytes into complete SSE lines. Handles lines split across
 * TCP chunks and multi-byte UTF-8 characters split across chunks.
 */
class SseLineReader {
  constructor() {
    this.decoder = new StringDecoder('utf8');
    this.pending = '';
  }

  push(buf) {
    this.pending += this.decoder.write(buf);
    const lines = this.pending.split(/\r?\n/);
    this.pending = lines.pop();
    return lines;
  }

  end() {
    const rest = this.pending + this.decoder.end();
    this.pending = '';
    return rest ? [rest] : [];
  }
}

/**
 * Rewrites OpenAI-style chat.completion.chunk objects so that thinking blocks
 * end up in `reasoning_content`. Every other field (role, tool_calls,
 * finish_reason, usage, provider-native reasoning) passes through untouched.
 */
class ChunkTransformer {
  constructor() {
    this.extractors = new Map(); // choice index -> ThinkingExtractor
    this.finished = new Set();
    this.template = null; // id/model/object/created from the last chunk, for flush chunks
  }

  _extractor(index) {
    if (!this.extractors.has(index)) this.extractors.set(index, new ThinkingExtractor());
    return this.extractors.get(index);
  }

  /** @returns {object[]} chunks to send to the client */
  transform(obj) {
    if (!obj || typeof obj !== 'object' || !Array.isArray(obj.choices) || obj.choices.length === 0) {
      return [obj];
    }
    this.template = { id: obj.id, object: obj.object, created: obj.created, model: obj.model };

    const out = [];
    for (const choice of obj.choices) {
      const index = choice.index ?? 0;
      const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
      const ex = this._extractor(index);

      const parts = typeof delta.content === 'string' ? ex.processChunk(delta.content) : [];
      if (choice.finish_reason) {
        parts.push(...ex.flush());
        this.finished.add(index);
      }

      const rest = { ...delta };
      delete rest.content;

      const deltas = parts.map(p => (p.type === 'thinking'
        ? { reasoning_content: p.content }
        : { content: p.content }));
      if (deltas.length === 0) deltas.push({});
      Object.assign(deltas[0], rest);

      deltas.forEach((d, i) => {
        const isLast = i === deltas.length - 1;
        const empty = Object.keys(d).length === 0;
        if (empty && !(isLast && (choice.finish_reason || obj.usage))) return;
        const c = { ...choice, delta: d };
        if (!isLast) c.finish_reason = null;
        const chunk = { ...obj, choices: [c] };
        if (!isLast) delete chunk.usage;
        out.push(chunk);
      });
    }
    return out;
  }

  /** Text still held back (stream ended without finish_reason). */
  flush() {
    const out = [];
    for (const [index, ex] of this.extractors) {
      if (this.finished.has(index)) continue;
      for (const p of ex.flush()) {
        const delta = p.type === 'thinking' ? { reasoning_content: p.content } : { content: p.content };
        out.push({ ...this.template, choices: [{ index, delta, finish_reason: null }] });
      }
    }
    return out;
  }
}

/**
 * Non-streaming: split thinking out of message.content.
 */
function cleanResponseObject(obj) {
  if (!obj || !Array.isArray(obj.choices)) return obj;
  for (const choice of obj.choices) {
    const msg = choice.message;
    if (!msg || typeof msg.content !== 'string') continue;
    const ex = new ThinkingExtractor();
    const parts = [...ex.processChunk(msg.content), ...ex.flush()];
    const thinking = parts.filter(p => p.type === 'thinking').map(p => p.content).join('');
    if (!thinking) continue;
    msg.content = parts.filter(p => p.type === 'content').map(p => p.content).join('');
    msg.reasoning_content = msg.reasoning_content ? `${msg.reasoning_content}\n\n${thinking}` : thinking;
  }
  return obj;
}

module.exports = {
  ThinkingExtractor,
  SseLineReader,
  ChunkTransformer,
  cleanResponseObject,
};
