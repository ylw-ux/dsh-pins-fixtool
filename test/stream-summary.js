/**
 * 探针：流式结束语义。
 *
 * "流看起来结束了"和"流真的结束了"是两件事：连接可以在句子中间断开，末尾既没有
 * finish_reason 也没有 [DONE]。只拼 delta 的实现会把半截回答当成完整总结存下来，
 * 而且看不出来。这里用假的 Response 喂给 streamSummary，逐个收尾方式断言结论：
 * 正常收尾保留正文；断开必须报错；finish_reason=length 必须报错；坏块可以保留正文，
 * 但提示要跟着正文一起存下来。
 */
const { CLIENT, functionSource, constantSource, createSuite } = require('./lib');
const { maskNonCode } = require('./mask');
const fs = require('fs');

const source = fs.readFileSync(CLIENT, 'utf8');

/** lib.js 的沙箱会丢掉函数前面的 `async`，所以这一个手工切。 */
function asyncFunctionSource(name) {
  const marker = `async function ${name}(`;
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`找不到异步函数 ${name}`);
  const masked = maskNonCode(source);
  let depth = 0;
  let index = masked.indexOf('{', start);
  for (; index < source.length; index += 1) {
    if (masked[index] === '{') depth += 1;
    else if (masked[index] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return source.slice(start, index + 1);
}

const PRELUDE = [
  constantSource(source, 'API_RESERVED_PARAMS'),
  constantSource(source, 'STREAM_TERMINAL_FINISH'),
  functionSource(source, 'guessApiFormat'),
  functionSource(source, 'parseApiExtraParams'),
  functionSource(source, 'apiErrorFor'),
  asyncFunctionSource('streamSummary'),
].join('\n');

/** One run against a fake SSE response made of `chunks` (strings, or byte arrays). */
function run(chunks, format = 'openai') {
  const parts = `const FIXTURE_CHUNKS = ${JSON.stringify(chunks)};
const fetch = async () => new Response(
  new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      for (const part of FIXTURE_CHUNKS) {
        controller.enqueue(Array.isArray(part) ? new Uint8Array(part) : encoder.encode(part));
      }
      controller.close();
    },
  }),
  { status: 200, headers: { 'content-type': 'text/event-stream' } },
);`;
  const streamSummary = new Function(`${parts}\n${PRELUDE}\nreturn streamSummary;`)();
  const config = { endpoint: 'https://example.test/v1', format, model: 'demo', maxTokens: 64, effort: '' };
  return streamSummary(config, 'key', 'prompt', undefined, () => {})
    .then((body) => ({ ok: true, body }))
    .catch((error) => ({ ok: false, error: String(error?.message ?? error) }));
}

const event = (object) => `data: ${JSON.stringify(object)}\n\n`;
const delta = (text) => event({ choices: [{ delta: { content: text } }] });
const stop = (reason) => event({ choices: [{ delta: {}, finish_reason: reason }] });
const DONE = 'data: [DONE]\n\n';

const suite = createSuite('流式结束语义');

(async () => {
  const normal = await run([delta('你好，'), event({ choices: [{ delta: { content: '世界。' }, finish_reason: 'stop' }] }), DONE]);
  suite.check('正常收尾（finish=stop + [DONE]）→ 正文完整', normal.ok && normal.body === '你好，世界。', JSON.stringify(normal));

  const dropped = await run([delta('前半段'), delta('，后半段')]);
  suite.check('中途断开（无 finish、无 [DONE]）→ 报错而不是收下', !dropped.ok && /结束标记/.test(dropped.error), JSON.stringify(dropped));

  const cut = await run([event({ choices: [{ delta: { content: '被截断的正文' }, finish_reason: 'length' }] }), DONE]);
  suite.check('finish_reason=length → 报"输出被截断"', !cut.ok && /截断/.test(cut.error), JSON.stringify(cut));

  // 思考型模型把额度烧完时正文可能是空的：结论必须是"截断"（与不流式路径一致），
  // 而不是"流式响应为空"——后者没有指向任何下一步动作。
  const emptyCut = await run([event({ choices: [{ delta: {}, finish_reason: 'length' }] }), DONE]);
  suite.check('空正文 + finish=length → 报截断而不是"为空"', !emptyCut.ok && /截断/.test(emptyCut.error), JSON.stringify(emptyCut));

  const emptyStop = await run([event({ choices: [{ delta: {}, finish_reason: 'stop' }] }), DONE]);
  suite.check('空正文 + 正常收尾 → 报"流式响应为空"', !emptyStop.ok && /流式响应为空/.test(emptyStop.error), JSON.stringify(emptyStop));

  const anthropic = await run(
    [
      event({ type: 'content_block_delta', delta: { type: 'text_delta', text: '先说' } }),
      event({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      event({ type: 'message_stop' }),
    ],
    'anthropic',
  );
  suite.check('Anthropic 正常收尾（stop_reason + message_stop）→ 正文完整', anthropic.ok && anthropic.body === '先说', JSON.stringify(anthropic));

  const anthropicDropped = await run(
    [event({ type: 'content_block_delta', delta: { type: 'text_delta', text: '只说了一半' } })],
    'anthropic',
  );
  suite.check('Anthropic 中途断开 → 报错', !anthropicDropped.ok && /结束标记/.test(anthropicDropped.error), JSON.stringify(anthropicDropped));

  const partial = await run([delta('正文'), 'data: {这不是 json}\n\n', event({ choices: [{ delta: { content: '结束' }, finish_reason: 'stop' }] }), DONE]);
  suite.check(
    '坏块不吞掉正文，但提示要跟着正文一起存下来',
    partial.ok && partial.body.startsWith('正文结束') && partial.body.includes('1 段响应没能解析'),
    JSON.stringify(partial),
  );

  const encoder = new TextEncoder();
  const bytes = encoder.encode(delta('中文内容') + stop('stop') + DONE);
  const middle = Math.floor(bytes.length / 2);
  const split = await run([Array.from(bytes.slice(0, middle)), Array.from(bytes.slice(middle))]);
  suite.check('UTF-8 字符被切在两个 chunk 之间 → 仍读全', split.ok && split.body === '中文内容', JSON.stringify(split));

  suite.end();
})();
