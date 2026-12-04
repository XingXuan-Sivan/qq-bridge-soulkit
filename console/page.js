// soulkit 插件的界面：只读展示人格/记忆/写回三条链路的状态。
// 数据全部来自 /plugin-api/soulkit/*（插件自己的接口），不直接读写 soulkit。
import { cardHtml } from '/console/components/card/card.js';
import { tableHtml } from '/console/components/table/table.js';

const host = document.getElementById('soulkitCards');

function token() {
  return localStorage.getItem('consoleToken') || '';
}

async function api(path) {
  const response = await fetch(`/plugin-api/soulkit${path}`, {
    headers: { 'x-console-token': token() },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data?.error || `HTTP ${response.status}`);
  return data;
}

function render(state, error) {
  const rows = error
    ? [['状态', `<span class="tag">读取失败</span> ${String(error.message || error)}`]]
    : [
      ['地址', state.baseUrl],
      ['世界线', state.world],
      ['记忆视角', state.memory.view],
      ['注入上限', `${state.memory.maxChars} 字`],
      ['已缓存会话', String(state.memory.cached)],
      ['写回', state.ingest.enabled ? '已启用' : '未启用'],
      ['写回队列', `${state.ingest.pending} 条`],
      ['上次写回', state.ingest.lastAt ? new Date(state.ingest.lastAt).toLocaleString() : '—'],
      ['上次错误', state.ingest.lastError || '—'],
    ];
  host.innerHTML = [
    cardHtml({
      title: 'soulkit 链路',
      description: '人格卡来自 soulkit；记忆在唤醒前预取并注入；会话写回按批发送。',
      actions: '<button class="btn" type="button" id="soulkitRefresh">刷新</button>',
      body: tableHtml([{ label: '项' }, { label: '值' }], rows),
    }),
  ].join('');
  document.getElementById('soulkitRefresh').addEventListener('click', () => load());
}

async function load() {
  try {
    const [status, ping] = await Promise.all([api('/status'), api('/ping')]);
    render({ ...status, version: ping.version }, null);
  } catch (error) {
    render(null, error);
  }
}

load();
