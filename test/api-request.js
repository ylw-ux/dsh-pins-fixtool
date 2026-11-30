/**
 * 探针：API 请求层的两部分纯逻辑。
 *
 * 格式猜测与错误翻译决定了"配错了能不能看懂"，它们不碰网络，可以被钉住。
 */
const { sandbox, createSuite } = require('./lib');

const { guessApiFormat, apiErrorFor } = sandbox(['guessApiFormat', 'apiErrorFor']);
const suite = createSuite('API 请求层：格式与错误');

suite.check('显式 anthropic', guessApiFormat('anthropic') === 'anthropic');
suite.check('显式 openai', guessApiFormat('openai') === 'openai');
suite.check('地址含 anthropic → anthropic', guessApiFormat('https://api.deepseek.com/anthropic') === 'anthropic');
suite.check('地址以 /messages 结尾 → anthropic', guessApiFormat('https://x.example.com/v1/messages') === 'anthropic');
suite.check('普通地址 → openai', guessApiFormat('https://api.example.com/v1/chat/completions') === 'openai');
suite.check('空值 → openai（默认）', guessApiFormat('') === 'openai' && guessApiFormat(null) === 'openai');

const text = (error) => String(error?.message ?? '');
suite.check('401 → key 无效', text(apiErrorFor(401, '')).includes('key 无效'));
suite.check('403 → 权限', text(apiErrorFor(403, '')).includes('没有权限'));
suite.check('404 → 地址', text(apiErrorFor(404, '')).includes('地址'));
suite.check('413 → 太长', text(apiErrorFor(413, '')).includes('太长'));
suite.check('429 → 限流', text(apiErrorFor(429, '')).includes('限流'));
suite.check('500 → 服务端错误', text(apiErrorFor(502, '')).includes('服务端错误'));
suite.check('400 → 一般失败且带回详情', text(apiErrorFor(400, JSON.stringify({ error: { message: 'bad model' } }))).includes('bad model'));
suite.check('非 JSON 响应体不抛', text(apiErrorFor(400, '<html>nope</html>')).includes('400'));

suite.end();
