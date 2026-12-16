/**
 * 探针：重新生成该用哪个模型（`resolveRegenerateModel`）。
 *
 * 这段逻辑出过一次真事故：它曾静默挑"任意可用模型"，用户设置里禁用的 API 却还能生成。
 * 三档策略必须钉住：原模型可用→用它；无记录/原模型不可用→默认；无记录且默认不可用→
 * 第一个可用；已知模型不可用且默认不可用→明确拒绝。
 */
const { sandbox, createSuite } = require('./lib');

const PREAMBLE = `
const MODELS_KEY = 'dsh-pins/models';
const MODEL_SECRET_PREFIX = 'dsh-pins/model-key:';
const LEGACY_MODEL_ID = 'legacy';
const API_SECRET_KEY = 'dsh-pins/api-key';
const API_SETTINGS_KEY = 'dsh-pins/api';

const STORE = {
  'dsh-pins/model-key:m1': 'sk-usable',
};

const fakeStorage = {
  getItem: (key) => (key in STORE ? STORE[key] : null),
  setItem: (key, value) => { STORE[key] = String(value); },
  removeItem: (key) => { delete STORE[key]; },
};
const globalThis = { localStorage: fakeStorage, sessionStorage: fakeStorage };

const MODELS = {
  version: 1,
  selectedId: 'm2',
  items: [
    { id: 'm1', name: '可用模型', endpoint: 'https://a.example.com/v1/chat/completions', format: 'openai', model: 'deepseek-flash', maxTokens: 8192, effort: '', remember: true },
    { id: 'm2', name: '测试', endpoint: 'https://b.example.com/v1/chat/completions', format: 'openai', model: 'test-model', maxTokens: 1024, effort: '', remember: false },
  ],
};

const readJson = (key, fallback) => (key === MODELS_KEY ? MODELS : fallback);
const writeJson = () => true;
const newId = () => 'generated';
`;

const api = sandbox(
  [
    'backupObject',
    'backupString',
    'backupNumber',
    'guessApiFormat',
    'normalizeModelProfile',
    'readLegacyApiConfig',
    'readModelsState',
    'selectedModel',
    'modelKeyFor',
    'legacyApiKey',
    'apiKeyFor',
    'summaryModelId',
    'modelReady',
    'firstConfiguredModelId',
    'resolveRegenerateModel',
  ],
  {
    preamble: PREAMBLE,
    constants: [],
  },
);

const suite = createSuite('重新生成：模型解析三档');

suite.check('列表解析正常', api.readModelsState().items.length === 2);
suite.check('m1 有 key → 可用', api.modelReady('m1') === true);
suite.check('m2 无 key → 不可用', api.modelReady('m2') === false);
suite.check('默认模型是 m2（不可用）', api.selectedModel().id === 'm2');
suite.check('第一个可用模型是 m1', api.firstConfiguredModelId() === 'm1');

{
  const item = { modelId: 'm1', model: 'deepseek-flash' };
  const resolved = api.resolveRegenerateModel(item);
  suite.check('记录模型可用 → 用记录模型', resolved.modelId === 'm1' && resolved.reason === '');
}
{
  const item = { model: 'deepseek-flash' };
  suite.check('按模型名回退匹配', api.summaryModelId(item) === 'm1');
  const resolved = api.resolveRegenerateModel(item);
  suite.check('无 modelId 但名字匹配可用 → 用 m1', resolved.modelId === 'm1');
}
{
  const item = { modelId: 'm2', model: 'test-model' };
  const resolved = api.resolveRegenerateModel(item);
  suite.check('原模型不可用且默认也不可用 → 拒绝（不偷偷换模型）', resolved.modelId === '' && resolved.reason.includes('都不可用'));
}
{
  const item = { modelId: '', model: '' };
  const resolved = api.resolveRegenerateModel(item);
  suite.check('无记录且默认不可用 → 用第一个可用并说明', resolved.modelId === 'm1' && resolved.reason.includes('没有记录模型'));
}
{
  // 把默认切到可用的 m1，验证第二档
  const state = api.readModelsState();
  state.selectedId = 'm1';
  const resolved = api.resolveRegenerateModel({ modelId: '', model: '' });
  suite.check('无记录且默认可用 → 用默认并说明', resolved.modelId === 'm1' && resolved.reason.includes('当前默认模型'));
}

suite.end();
