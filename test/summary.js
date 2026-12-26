/**
 * 探针：总结数据层（记录校验、提示词填充、备份往返）。
 *
 * 这些是不碰浏览器的纯函数：记录怎么容错、提示词怎么把片段塞进去、备份里怎么并列携带。
 */
const { sandbox, createSuite } = require('./lib');

const api = sandbox(
  ['anchorQuote', 'normalizeSummarySource', 'normalizeSummary', 'normalizeSummariesState', 'summaryMatches', 'filterSummaries',
  'summaryLastActivity', 'summarySourceBlock', 'buildSummaryPrompt', 'cleanSummaryTitle', 'clipSummaryTitle', 'splitSummaryReply',
  'suggestSummaryTitle', 'normalizeTag', 'normalizeSort', 'backupObject', 'backupNumber', 'backupString', 'backupTags', 'backupAnchor',
  'backupPin', 'backupSession', 'parseBackup', 'contentSignatureOf', 'slotKeyOf', 'textKeyOf', 'diffPins', 'queueTagUnion', 'planImport'],
  {
    constants: [
      'BACKUP_FORMAT', 'BACKUP_VERSION', 'BACKUP_MAX_BYTES', 'BACKUP_MAX_PINS', 'BACKUP_MAX_SESSIONS',
      'BACKUP_MAX_TEXT', 'BACKUP_MAX_TAGS_PER_PIN', 'BACKUP_MAX_EXTRA_TAGS', 'BACKUP_MAX_TITLE',
      'ANCHOR_FIELDS', 'CONTENT_FIELDS', 'BACKUP_ANCHOR_NUMBERS', 'BACKUP_ANCHOR_FLAGS', 'SORT_MODES', 'BAR_MODES',
      'SUMMARIES_VERSION', 'DEFAULT_SUMMARY_PROMPT', 'MAX_SUMMARIES', 'MAX_SUMMARY_BODY',
      'MAX_SUMMARY_TITLE', 'MAX_SUMMARY_EXCERPT', 'MAX_SUMMARY_SOURCES',
      'SUMMARY_DRAFT_TTL_MS',
    ],
  },
);

const suite = createSuite('总结数据层：记录 / 提示词 / 备份');

const summary = (over = {}) => ({
  id: 'sum-1',
  title: '存储设计取舍',
  body: '## 概览\n这一版的核心是……',
  createdAt: 1764500000000,
  sources: [{ sessionId: 's1', pinId: 'p1', sessionTitle: '会话一', turn: 3, excerpt: '摘录', capturedAt: 1 }],
  ...over,
});

// 1. 记录校验
suite.check('合法记录保留字段', api.normalizeSummary(summary()).sources.length === 1);
suite.check('缺 id → null', api.normalizeSummary({ body: 'x' }) === null);
suite.check('缺 body → null', api.normalizeSummary({ id: 'a' }) === null);
suite.check('数组/字符串不是记录', api.normalizeSummary([]) === null && api.normalizeSummary('x') === null);
suite.check('标题为空 → 未命名', api.normalizeSummary(summary({ title: '' })).title === '未命名总结');
suite.check('正文超长截断', api.normalizeSummary(summary({ body: 'x'.repeat(api.MAX_SUMMARY_BODY + 10) })).body.length === api.MAX_SUMMARY_BODY);
suite.check('来源缺字段被丢弃', api.normalizeSummary(summary({ sources: [{ sessionId: 's1' }, { sessionId: 's1', pinId: 'p1' }] })).sources.length === 1);
suite.check('来源超上限截断', api.normalizeSummary(summary({ sources: Array.from({ length: api.MAX_SUMMARY_SOURCES + 5 }, (_, i) => ({ sessionId: 's', pinId: `p${i}` })) })).sources.length === api.MAX_SUMMARY_SOURCES);
suite.check('来源摘录截到 200 字', api.normalizeSummary(summary({ sources: [{ sessionId: 's', pinId: 'p', excerpt: 'y'.repeat(500) }] })).sources[0].excerpt.length === api.MAX_SUMMARY_EXCERPT);

// 2. 整键容错
{
  const state = api.normalizeSummariesState({ items: [summary(), summary({ body: '另一份' }), { id: 'no-body' }] });
  suite.check('同 id 只留第一条、坏记录丢弃', state.items.length === 1 && state.version === api.SUMMARIES_VERSION);
  suite.check('非对象输入 → 空列表', api.normalizeSummariesState(null).items.length === 0);
  const many = api.normalizeSummariesState({ items: Array.from({ length: api.MAX_SUMMARIES + 3 }, (_, i) => summary({ id: `s${i}` })) });
  suite.check(`条数封顶 ${api.MAX_SUMMARIES}`, many.items.length === api.MAX_SUMMARIES);
}

// 3. 提示词填充
{
  const sources = [
    { sessionTitle: '论文', turn: 2, text: '片段甲' },
    { sessionTitle: '会话二', turn: 0, text: '片段乙' },
  ];
  const filled = api.buildSummaryPrompt('请总结：\n\n{{sources}}\n\n结束', sources);
  suite.check('占位符被替换', filled.includes('[来源 1] 会话「论文」 · 第 2 轮') && filled.includes('片段甲'));
  suite.check('没有轮次时不写「第 0 轮」', filled.includes('[来源 2] 会话「会话二」') && !filled.includes('第 0 轮'));
  suite.check('末尾的模板文字保留', filled.trimEnd().endsWith('结束'));
  const noPlaceholder = api.buildSummaryPrompt('只写了一句话', sources);
  suite.check('模板里没有占位符 → 片段追加在后面（不丢材料）', noPlaceholder.includes('只写了一句话') && noPlaceholder.includes('片段甲') && noPlaceholder.includes('片段乙'));
  suite.check('模板为空 → 用默认提示词', api.buildSummaryPrompt('', sources).includes('只使用下面的片段'));
}
{
  suite.check('默认提示词带占位符', api.DEFAULT_SUMMARY_PROMPT.includes('{{sources}}'));
  suite.check(
    '默认提示词要求第一行写标题且不用 Markdown 修饰',
    api.DEFAULT_SUMMARY_PROMPT.includes('第一行只写') && api.DEFAULT_SUMMARY_PROMPT.includes('不要用 Markdown 修饰'),
  );
  const filled = api.buildSummaryPrompt(api.DEFAULT_SUMMARY_PROMPT, [{ sessionTitle: 'a', turn: 1, text: 'x' }]);
  suite.check('默认提示词填充后不再残留占位符', !filled.includes('{{sources}}') && filled.includes('[来源 1]'));
}
{
  const promptApi = sandbox(['readPromptTemplate'], {
    constants: ['PROMPT_KEY', 'DEFAULT_SUMMARY_PROMPT', 'LEGACY_DEFAULT_SUMMARY_PROMPT'],
    preamble: 'function readJson(key, fallback) { return globalThis.__dshPinsPromptProbe === undefined ? fallback : globalThis.__dshPinsPromptProbe; }',
  });
  globalThis.__dshPinsPromptProbe = undefined;
  suite.check('未保存自定义提示词 → 用新默认提示词', promptApi.readPromptTemplate() === api.DEFAULT_SUMMARY_PROMPT);
  globalThis.__dshPinsPromptProbe = api.LEGACY_DEFAULT_SUMMARY_PROMPT;
  suite.check('旧的默认提示词保存值 → 自动升级到新默认提示词', promptApi.readPromptTemplate() === api.DEFAULT_SUMMARY_PROMPT);
  globalThis.__dshPinsPromptProbe = '我的自定义提示词';
  suite.check('真正的自定义提示词保持不变', promptApi.readPromptTemplate() === '我的自定义提示词');
  delete globalThis.__dshPinsPromptProbe;
}

// 4. 标题猜测
suite.check('标题取第一行并去掉 markdown 前缀', api.suggestSummaryTitle('## 概览\n正文') === '概览');
suite.check('标题去掉整行加粗/代码修饰', api.suggestSummaryTitle('**概览**\n正文') === '概览' && api.suggestSummaryTitle('`概览`\n正文') === '概览');
suite.check('标题去掉“标题：”前缀', api.suggestSummaryTitle('标题： 概览\n正文') === '概览');
suite.check('空正文 → 未命名总结', api.suggestSummaryTitle('   \n\n') === '未命名总结');
suite.check('超长标题加省略号', api.suggestSummaryTitle('这是一个非常非常长的标题'.repeat(5)).endsWith('…'));
{
  const split = api.splitSummaryReply('## **概览**\n\n正文第一段\n');
  suite.check('AI 回复首行拆成标题、其余是正文', split.title === '概览' && split.body === '正文第一段');
  const sentence = api.splitSummaryReply('这是一句普通的开场总结。\n\n正文第一段\n');
  suite.check('模型没按标题格式回复时不丢首句', sentence.title === '这是一句普通的开场总结。' && sentence.body.startsWith('这是一句普通的开场总结。'));
  const single = api.splitSummaryReply('只有一行');
  suite.check('单行回复没有正文可拆 → 正文保持原文', single.title === '只有一行' && single.body === '只有一行');
  suite.check('空回复拆出空标题和正文', api.splitSummaryReply('  ').title === '' && api.splitSummaryReply('  ').body === '');
}

// 5. 备份往返与合并
{
  const file = {
    format: api.BACKUP_FORMAT,
    version: api.BACKUP_VERSION,
    data: { sessions: {}, summaries: [summary()] },
  };
  const parsed = api.parseBackup(JSON.stringify(file));
  suite.check('备份可解析并带出总结', parsed.ok && parsed.backup.data.summaries.length === 1);
  const empty = api.planImport(parsed.backup, { sessions: {}, summaries: [] });
  suite.check('空本地：总结进新增', empty.summaryAdd.length === 1 && empty.summaryDuplicates === 0 && empty.summaryConflicts === 0);
  const sameLocal = api.planImport(parsed.backup, { sessions: {}, summaries: [summary()] });
  suite.check('同 id 同正文：判重复、不新增', sameLocal.summaryAdd.length === 0 && sameLocal.summaryDuplicates === 1);
  const changed = api.planImport(parsed.backup, { sessions: {}, summaries: [summary({ body: '被人改过' })] });
  suite.check('同 id 内容不同：保留本机、计为冲突', changed.summaryAdd.length === 0 && changed.summaryConflicts === 1);
}

// 6. 草稿 24 小时 TTL
{
  const now = Date.now();
  const make = (id, draft, ageMs) => ({ id, body: 'x', draft, createdAt: now - ageMs, sources: [] });
  const state = api.normalizeSummariesState({
    items: [
      make('fresh', true, 60 * 60 * 1000),
      make('expired', true, 25 * 60 * 60 * 1000),
      make('saved-old', false, 25 * 60 * 60 * 1000),
    ],
  });
  suite.check('24h 内的草稿保留', state.items.some((item) => item.id === 'fresh'));
  suite.check('超过 24h 的草稿被清理', !state.items.some((item) => item.id === 'expired'));
  suite.check('正式总结不受草稿 TTL 影响', state.items.some((item) => item.id === 'saved-old'));
}

// 总结搜索：同一个框搜标题、正文、来源会话名与摘录
{
  const items = [
    { id: 'a', title: '存储设计取舍', body: '核心是压缩与回放', sources: [{ sessionTitle: '会话一', excerpt: '摘录甲' }] },
    { id: 'b', title: 'UI 笔记', body: '卡片与边', sources: [{ sessionTitle: '片段地图讨论', excerpt: '摘录乙' }] },
  ];
  suite.check('空查询 → 全部', api.filterSummaries(items, '').length === 2 && api.filterSummaries(items, '   ').length === 2);
  suite.check('标题命中', api.filterSummaries(items, '存储').map((item) => item.id).join(',') === 'a');
  suite.check('正文命中', api.filterSummaries(items, '压缩').map((item) => item.id).join(',') === 'a');
  suite.check('来源会话名命中', api.filterSummaries(items, '片段地图').map((item) => item.id).join(',') === 'b');
  suite.check('来源摘录命中', api.filterSummaries(items, '摘录乙').map((item) => item.id).join(',') === 'b');
  suite.check(
    '多个词是 AND',
    api.filterSummaries(items, 'UI 卡片').map((item) => item.id).join(',') === 'b' && api.filterSummaries(items, 'UI 压缩').length === 0,
  );
  suite.check('无命中 → 空', api.filterSummaries(items, '不存在的词').length === 0);
  suite.check('坏输入不抛', api.filterSummaries(null, 'x').length === 0 && api.summaryMatches(undefined, 'x') === false);
}

suite.end();
