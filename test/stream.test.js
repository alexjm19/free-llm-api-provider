'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  ThinkingExtractor,
  SseLineReader,
  ChunkTransformer,
  cleanResponseObject,
} = require('../src/stream');

test('ThinkingExtractor: extrae un bloque al inicio', () => {
  const ex = new ThinkingExtractor();
  const parts = [...ex.processChunk('<think>razono</think>Hola'), ...ex.flush()];
  assert.deepEqual(parts, [
    { type: 'thinking', content: 'razono' },
    { type: 'content', content: 'Hola' },
  ]);
});

test('ThinkingExtractor: tolera tags partidos entre trozos', () => {
  const ex = new ThinkingExtractor();
  const parts = [];
  for (const chunk of ['<tho', 'ught>pen', 'sando</thou', 'ght> mundo']) {
    parts.push(...ex.processChunk(chunk));
  }
  parts.push(...ex.flush());
  assert.equal(parts.filter(p => p.type === 'thinking').map(p => p.content).join(''), 'pensando');
  assert.equal(parts.filter(p => p.type === 'content').map(p => p.content).join(''), 'mundo');
});

test('ThinkingExtractor: permite espacios iniciales antes del tag', () => {
  const ex = new ThinkingExtractor();
  const parts = [...ex.processChunk('  \n<thought>x</thought>y'), ...ex.flush()];
  assert.equal(parts.filter(p => p.type === 'thinking').map(p => p.content).join(''), 'x');
  assert.equal(parts.filter(p => p.type === 'content').map(p => p.content).join(''), 'y');
});

test('ThinkingExtractor: no toca un tag en medio del texto', () => {
  const ex = new ThinkingExtractor();
  const parts = [...ex.processChunk('Usa <think> así'), ...ex.flush()];
  assert.equal(parts.filter(p => p.type === 'thinking').length, 0);
  assert.equal(parts.map(p => p.content).join(''), 'Usa <think> así');
});

test('ThinkingExtractor: emite thinking incremental y flush suelta el tag parcial', () => {
  const ex = new ThinkingExtractor();
  assert.deepEqual(ex.processChunk('<think>cortado'), [{ type: 'thinking', content: 'cortado' }]);
  assert.deepEqual(ex.flush(), []);

  const ex2 = new ThinkingExtractor();
  assert.deepEqual(ex2.processChunk('<think>texto</thi'), [{ type: 'thinking', content: 'texto' }]);
  assert.deepEqual(ex2.flush(), [{ type: 'thinking', content: '</thi' }]);
});

test('SseLineReader: reconstruye líneas partidas y UTF-8 partido', () => {
  const reader = new SseLineReader();
  const full = 'data: {"content":"Hola señor ñandú"}\n\ndata: [DONE]\n\n';
  const buf = Buffer.from(full, 'utf8');
  const cut1 = buf.indexOf(Buffer.from('señor')) + 1; // inside a multibyte char
  const cut2 = buf.indexOf(Buffer.from('[DONE]')) + 3;
  const lines = [
    ...reader.push(buf.subarray(0, cut1)),
    ...reader.push(buf.subarray(cut1, cut2)),
    ...reader.push(buf.subarray(cut2)),
    ...reader.end(),
  ].filter(line => line.trim());
  assert.deepEqual(lines, [
    'data: {"content":"Hola señor ñandú"}',
    'data: [DONE]',
  ]);
});

test('SseLineReader: entrega la última línea sin salto final', () => {
  const reader = new SseLineReader();
  assert.deepEqual(reader.push(Buffer.from('data: {"a":1}')), []);
  assert.deepEqual(reader.end(), ['data: {"a":1}']);
});

test('ChunkTransformer: conserva role, tool_calls y finish_reason', () => {
  const tr = new ChunkTransformer();
  const base = { id: 'x', object: 'chat.completion.chunk', model: 'm' };
  const out = [
    ...tr.transform({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: null } }] }),
    ...tr.transform({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'f', arguments: '' } }] } }] }),
    ...tr.transform({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
    ...tr.flush(),
  ];
  assert.equal(out[0].choices[0].delta.role, 'assistant');
  assert.ok(out.some(c => c.choices[0].delta.tool_calls));
  assert.ok(out.some(c => c.choices[0].finish_reason === 'tool_calls'));
});

test('ChunkTransformer: mueve thinking a reasoning_content', () => {
  const tr = new ChunkTransformer();
  const chk = c => ({ id: 'x', object: 'chat.completion.chunk', model: 'm', choices: [{ index: 0, delta: { content: c } }] });
  const out = [...tr.transform(chk('<thi')), ...tr.transform(chk('nk>pienso</think>respuesta')), ...tr.flush()];
  const reasoning = out.map(c => c.choices[0].delta.reasoning_content).filter(Boolean).join('');
  const content = out.map(c => c.choices[0].delta.content).filter(Boolean).join('');
  assert.equal(reasoning, 'pienso');
  assert.equal(content, 'respuesta');
});

test('ChunkTransformer: los objetos sin choices pasan intactos (usage)', () => {
  const tr = new ChunkTransformer();
  const usageChunk = { id: 'x', choices: [], usage: { total_tokens: 10 } };
  assert.deepEqual(tr.transform(usageChunk), [usageChunk]);
});

test('cleanResponseObject: separa thinking del content', () => {
  const obj = {
    choices: [{ message: { role: 'assistant', content: '<thought>pienso</thought>hola' } }],
  };
  cleanResponseObject(obj);
  assert.equal(obj.choices[0].message.content, 'hola');
  assert.equal(obj.choices[0].message.reasoning_content, 'pienso');
});

test('cleanResponseObject: deja intacto el texto sin thinking', () => {
  const obj = { choices: [{ message: { role: 'assistant', content: 'hola' } }] };
  cleanResponseObject(obj);
  assert.equal(obj.choices[0].message.content, 'hola');
  assert.equal(obj.choices[0].message.reasoning_content, undefined);
});
