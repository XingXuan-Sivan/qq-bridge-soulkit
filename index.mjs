// soulkit 插件：人格来源 + 长期记忆注入 + 会话写回（docs/spec/PERSONA_PROVIDER.md、
// docs/spec/MEMORY_SUBSYSTEM.md）。
//
// 三件事都在同一个插件里，因为它们是同一份 soulkit 数据的三个方向：
//   1) 人格：把 `GET /api/persona/card` 翻译成 persona-provider/1 的三态返回。
//      缓存 TTL、单飞、旧卡降级、失败节流全部在内核的注册表里。
//   2) 记忆：唤醒前把 `POST /api/recall` 的结果放进提示词块 `soulkit`。
//      块渲染是同步的，所以检索在 onInbound 里预取、块只读缓存；失败保留上一份。
//   3) 写回：把会话里的用户/助手文本攒成事件，批量 POST `/api/ingest`，
//      队列落插件状态、默认关闭。
import { createHash } from 'node:crypto';

const DEFAULT_BASE_URL = 'http://127.0.0.1:3110';
const DEFAULT_TIMEOUT_MS = 1200;
const DEFAULT_RECALL_TIMEOUT_MS = 900;
const DEFAULT_INJECT_MAX = 1200;
const BLOCK_MAX_CHARS = 2000;
// 同一条会话的检索按这个间隔预取：消息连发时不重复打 soulkit。
const RECALL_MIN_INTERVAL_MS = 15_000;
// soulkit 的检索是「按关键词/主题回忆」，喂整段历史没有意义，也会拖慢它。
const MAX_QUERY_CHARS = 600;
// soulkit 的卡片正文以「【人格卡：星苒｜257399a91c】」开头；桥接自己会注入【当前角色】，
// 这一行留着就是重复，剥掉。
const CARD_HEADER_RE = /^【人格卡：[^】]*】[ \t]*\r?\n?/;
// soulkit 的绑定按 `<group|private>:<id>` 存（它只服务 QQ，平台由 `platform` 参数表达），
// 而桥接的会话 key 是 `<platform>:<kind>:<id>`。这里只做一次形态转换：
// 认得出新形态就剥掉平台前缀，认不出（旧形态或别处传进来的自定义 key）就原样透传。
const PLATFORM_KEY_RE = /^[a-z][a-z0-9-]{0,15}:(group|private):(\d+)$/;

const INGEST_DEFAULTS = {
  enabled: false,
  maxQueue: 200,
  batchSize: 40,
  flushIntervalMs: 1500,
  timeoutMs: 5000,
};

function normalizeBaseUrl(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return DEFAULT_BASE_URL;
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return DEFAULT_BASE_URL;
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return DEFAULT_BASE_URL;
  }
}

function clampInt(raw, min, max, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function soulkitKey(key) {
  const raw = String(key ?? '');
  const m = PLATFORM_KEY_RE.exec(raw);
  return m ? `${m[1]}:${m[2]}` : raw;
}

function soulkitChat(key) {
  return soulkitKey(key);
}

function truncate(text, max) {
  const value = String(text ?? '');
  if (max <= 0) return '';
  if (value.length <= max) return value;
  let end = max;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
}

// 桥接的钩子载荷里没有 QQ 消息 id（src/bridge.js 的 onInbound 只给
// key/text/userId/at/backfill），而 soulkit 用 `platform|messageId` 做去重键，
// 没有它同一批重投就会变成重复事件。这里用内容指纹冒充稳定 id：
// 同一条队列项重投时指纹不变，去重才生效；不同消息几乎不会撞。
function messageFingerprint(parts) {
  const digest = createHash('sha1').update(parts.join('\u0001')).digest('hex');
  return `bridge-${digest.slice(0, 24)}`;
}

/** 把 soulkit 的错误体压成一行，够贴进 /status 就行。 */
function summarizeError(json) {
  if (!json) return '';
  try {
    const text = typeof json === 'string' ? json : JSON.stringify(json);
    return text.slice(0, 200);
  } catch {
    return '';
  }
}

function recallText(payload) {
  // soulkit 的成品 text 就是这一段；不要在桥接侧重排或再包一层标题。
  if (typeof payload?.text === 'string' && payload.text.trim()) return payload.text;
  if (typeof payload?.block?.text === 'string' && payload.block.text.trim()) return payload.block.text;
  // 旧形状兜底：只有没有成品 text 时才从 facts 拼。
  const facts = Array.isArray(payload?.facts) ? payload.facts : [];
  const lines = facts.map((fact) => String(fact?.text ?? '').trim()).filter(Boolean);
  if (!lines.length) return '';
  const name = String(payload?.character?.name ?? '').trim();
  return (name ? `${name}的记忆：\n` : '') + lines.join('\n');
}

function soulView(soul) {
  const id = String(soul?.id ?? '').trim();
  if (!id) return null;
  return {
    id,
    name: String(soul?.name ?? id).trim() || id,
    description: String(soul?.description ?? ''),
    chars: Number.isFinite(soul?.chars) ? soul.chars : String(soul?.text ?? '').length,
    updatedAt: Number.isFinite(soul?.updatedAt) ? soul.updatedAt : null,
  };
}

function normalizeIngest(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: source.enabled === true,
    maxQueue: clampInt(source.maxQueue, 10, 2000, INGEST_DEFAULTS.maxQueue),
    batchSize: clampInt(source.batchSize, 1, 200, INGEST_DEFAULTS.batchSize),
    flushIntervalMs: clampInt(source.flushIntervalMs, 500, 60_000, INGEST_DEFAULTS.flushIntervalMs),
    timeoutMs: clampInt(source.timeoutMs, 300, 30_000, INGEST_DEFAULTS.timeoutMs),
  };
}

export async function activate(ctx) {
  const baseUrl = normalizeBaseUrl(ctx.config.baseUrl);
  const timeoutMs = clampInt(ctx.config.timeoutMs, 200, 5000, DEFAULT_TIMEOUT_MS);
  const world = typeof ctx.config.world === 'string' && ctx.config.world.trim() ? ctx.config.world.trim() : 'main';
  const memory = ctx.config.memory && typeof ctx.config.memory === 'object' ? ctx.config.memory : {};
  const view = memory.view === 'full' ? 'full' : 'self';
  const recallTimeoutMs = clampInt(memory.timeoutMs, 200, 5000, DEFAULT_RECALL_TIMEOUT_MS);
  const injectMax = clampInt(memory.maxChars, 0, BLOCK_MAX_CHARS, DEFAULT_INJECT_MAX);
  const recallUrl = `${baseUrl}/api/recall`;
  const ingestUrl = `${baseUrl}/api/ingest`;

  async function call(path, { method = 'GET', body } = {}) {
    const url = new URL(`${baseUrl}${path}`);
    if (method === 'GET') {
      if (!url.searchParams.has('world')) url.searchParams.set('world', world);
    }
    const response = await ctx.http.requestJson(url.href, {
      timeoutMs,
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify({ ...body, world: body.world ?? world }),
    });
    return response.json ?? {};
  }

  async function readSoul(id) {
    const data = await call(`/api/soul?id=${encodeURIComponent(String(id))}`);
    const soul = data.soul ?? {};
    return {
      id: String(soul.id ?? id),
      name: String(soul.name ?? id),
      description: String(soul.description ?? ''),
      text: String(soul.text ?? ''),
      chars: Number.isFinite(soul.chars) ? soul.chars : String(soul.text ?? '').length,
      updatedAt: Number.isFinite(soul.updatedAt) ? soul.updatedAt : null,
    };
  }

  // ── 1) 人格来源 ──────────────────────────────────────────────
  ctx.persona.register({
    id: 'soulkit',
    contract: 'persona-provider/1',
    capabilities: {
      perSession: true,
      conditional: true,
      listable: true,
      catalog: true,
      create: true,
      update: true,
      rename: false,
      remove: false,
      // 会话级换绑：控制台选了哪张卡，就把 soulkit 侧的绑定改成它。
      bind: true,
    },
    async get(key, options = {}) {
      if (!key) return { status: 'none', reason: 'no-key' };
      const etag = typeof options.etag === 'string' && options.etag ? options.etag : null;
      const url = new URL(cardUrl(baseUrl, key));
      const response = await ctx.http.requestJson(url.href, {
        timeoutMs,
        headers: etag ? { 'if-none-match': etag } : undefined,
      });
      if (response.status === 304) {
        return { status: 'not-modified', etag: response.etag ?? etag };
      }

      const data = response.json ?? {};
      if (data.mode === 'none') {
        return { status: 'none', reason: typeof data.reason === 'string' ? data.reason : 'unbound' };
      }
      if (data.mode !== 'card') throw new Error(`soulkit 返回未知 mode: ${String(data.mode)}`);

      const name = String(data.name ?? '').trim();
      const text = String(data.text ?? '').replace(CARD_HEADER_RE, '').trim();
      if (!name) throw new Error('soulkit 返回的人格卡缺少 name');
      if (!text) throw new Error('soulkit 返回的人格卡缺少正文');

      // 指纹由内核注册表按最终正文计算：soulkit 的 sha 覆盖的是它的拼装输入，
      // 不是桥接这里剥掉标题行之后的正文，直接透传会出现「内容变了指纹没变」。
      return { status: 'card', card: { name, text }, etag: response.etag ?? null };
    },

    // ── 换绑：控制台给本会话选了哪张卡，就让 soulkit 的绑定跟着改 ──
    async bind(key, { id } = {}) {
      const soulId = String(id ?? '').trim();
      if (!soulId) throw new Error('bind 缺少人格卡 id');
      const chat = soulkitKey(key);
      if (!chat) throw new Error('bind 缺少会话 key');
      const data = await call('/api/characters');
      const characters = Array.isArray(data.characters) ? data.characters : [];
      let hit = characters.find((item) => item.soul === soulId)
        ?? characters.find((item) => item.id === soulId)
        ?? characters.find((item) => item.slug === soulId);
      if (!hit) {
        // 卡（soul）和角色（character）是两层：世界里的角色只是某张卡的一个实例。
        // 控制台能选的永远是卡，所以选了还没有角色的卡就现建一个。
        const souls = await call('/api/souls');
        const soul = (Array.isArray(souls.souls) ? souls.souls : []).find((item) => item.id === soulId);
        if (!soul) throw new Error(`soulkit 里没有人格卡「${soulId}」`);
        const created = await call('/api/characters/create', {
          method: 'POST',
          body: { name: String(soul.name ?? soulId), soul: soulId },
        });
        hit = created.character;
        if (!hit?.id) throw new Error(`为「${soulId}」创建角色失败`);
      }
      // switch = 原子换绑（旧主角色解绑 + 新主角色绑定），没绑过时等价于新建。
      return call('/api/bindings', {
        method: 'POST',
        body: { action: 'switch', platform: 'qq', chat, characterId: hit.id },
      });
    },

    async unbind(key) {
      const chat = soulkitKey(key);
      if (!chat) return null;
      try {
        return await call('/api/bindings', { method: 'POST', body: { action: 'unbind', platform: 'qq', chat } });
      } catch (error) {
        // 本来就没绑：这不是错误，调用方只是要求「这个会话别再用 provider 的卡」。
        if (String(error?.message ?? error).includes('没有 active 绑定')) return null;
        throw error;
      }
    },

    // ── 目录扩展：人格卡列表与正文读写（不参与会话注入的缓存） ──
    async list() {
      const data = await call('/api/souls');
      return (Array.isArray(data.souls) ? data.souls : []).map(soulView).filter(Boolean);
    },
    async read(id) {
      return readSoul(id);
    },
    async update(id, { text } = {}) {
      const data = await call('/api/souls/prompt', { method: 'POST', body: { id: String(id), text: String(text ?? '') } });
      const soul = data.soul ?? {};
      return {
        id: String(soul.id ?? id),
        name: String(soul.name ?? id),
        text: String(soul.text ?? ''),
        chars: Number.isFinite(soul.chars) ? soul.chars : String(soul.text ?? '').length,
        updatedAt: Number.isFinite(soul.updatedAt) ? soul.updatedAt : null,
      };
    },
    async create({ id, name, text = '', description = '' } = {}) {
      const data = await call('/api/souls/create', {
        method: 'POST',
        body: { id: String(id ?? ''), name: String(name ?? ''), text: String(text), description: String(description) },
      });
      const soul = data.soul ?? {};
      return {
        id: String(soul.id ?? id),
        name: String(soul.name ?? name),
        description: String(soul.description ?? description),
        chars: Number.isFinite(soul.chars) ? soul.chars : 0,
        updatedAt: Number.isFinite(soul.updatedAt) ? soul.updatedAt : null,
      };
    },
    // 按 id 取正文：控制台的「另存为内部人格」用它。
    async card(id) {
      const soul = await readSoul(id);
      return { name: soul.name, text: soul.text };
    },
  });

  // ── 2) 记忆注入 ──────────────────────────────────────────────
  const recallCache = new Map();
  const recallAt = new Map();

  async function refreshRecall(key, query) {
    const body = { platform: 'qq', chat: soulkitChat(key), view };
    const q = String(query ?? '').trim().slice(0, MAX_QUERY_CHARS);
    if (q) body.query = q;
    // 不传 limit：内核给的是「字符预算」，soulkit 的 limit 是「条数」，语义不同；
    // 截断由这里的 maxChars 统一做。
    const response = await ctx.http.requestJson(recallUrl, {
      method: 'POST',
      timeoutMs: recallTimeoutMs,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (response?.status !== 200) throw new Error(`soulkit recall HTTP ${response?.status ?? '?'}`);
    // abstained（没有匹配）是正常结果：缓存空文本，让块整段消失。
    recallCache.set(key, recallText(response.json).trim());
    recallAt.set(key, Date.now());
  }

  ctx.prompt.register({
    id: 'soulkit',
    label: 'soulkit 记忆',
    profiles: ['context'],
    // 同步渲染：只读缓存。缓存由 onInbound 预取，新会话的第一条消息也会先取再唤醒。
    render: ({ key }) => recallCache.get(key) ?? '',
  });

  // ── 3) 会话写回 ──────────────────────────────────────────────
  const stored = ctx.state.read('ingest');
  let queue = Array.isArray(stored?.queue) ? stored.queue.slice(-INGEST_DEFAULTS.maxQueue) : [];
  let timer = null;
  let flushing = false;
  // 计数要落盘：进程被 launcher 重启后还能看到「发出去多少、丢了多少」，
  // 否则排查写回停摆只能靠猜。
  const ingestStats = {
    sent: 0,
    dropped: 0,
    failed: 0,
    skippedBackfill: 0,
    lastAccepted: 0,
    lastDuplicates: 0,
    lastUnbound: 0,
    lastInternal: 0,
    lastStatus: 0,
    lastError: '',
    lastAt: 0,
    ...(stored?.stats && typeof stored.stats === 'object' ? stored.stats : {}),
  };

  const ingestConfig = () => normalizeIngest(ctx.config.ingest);

  function persist() {
    ctx.state.write('ingest', { queue, stats: ingestStats });
  }

  function eventOf({ key, role, text, ts, userId }) {
    const chat = soulkitChat(key);
    if (!chat) return null;
    const body = String(text ?? '').slice(0, 4000);
    if (!body.trim()) return null;
    const platform = /^([a-z][a-z0-9-]{0,15}):/.exec(String(key ?? ''))?.[1] ?? '';
    const at = Number(ts) || Date.now();
    const eventRole = role === 'assistant' ? 'assistant' : 'user';
    // 助手的话没有「发送者账号」；用户的话必须有，soulkit 用它做发送者身份。
    const senderId = eventRole === 'user' ? String(userId ?? 'unknown') : null;
    return {
      platform,
      chat,
      ts: at,
      role: eventRole,
      text: body,
      sender: senderId ? { account: senderId, displayName: '' } : {},
      senderId,
      origin: platform,
      // soulkit 用 (platform|messageId) 去重；桥接没有真实消息 id，用内容指纹。
      messageId: messageFingerprint([platform, chat, String(at), eventRole, senderId ?? '', body]),
      // internal 由 soulkit 服务端判定（运行期旁白），客户端只声明来源。
      source: { kind: 'bridge' },
    };
  }

  function enqueue(input) {
    const config = ingestConfig();
    if (!config.enabled) return false;
    const event = eventOf(input);
    if (!event) return false;
    queue.push(event);
    if (queue.length > config.maxQueue) queue.splice(0, queue.length - config.maxQueue);
    persist();
    return true;
  }

  async function flush() {
    const config = ingestConfig();
    if (!config.enabled || flushing || !queue.length) return;
    flushing = true;
    const batch = queue.slice(0, config.batchSize);
    try {
      const response = await ctx.http.requestJson(ingestUrl, {
        method: 'POST',
        timeoutMs: config.timeoutMs,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ events: batch }),
      });
      const status = Number(response?.status ?? 0);
      if (!response || status >= 400) {
        ingestStats.failed += 1;
        ingestStats.lastAt = Date.now();
        ingestStats.lastStatus = status;
        ingestStats.lastError = `HTTP ${status || '?'} ${summarizeError(response?.json)}`.trim();
        // 4xx 是载荷/schema 问题：原样重投只会永久堵住队列（每轮撞同一次 400），
        // 整批丢掉并记账；5xx / 超时算服务端瞬时故障，保留重试。
        if (status >= 400 && status < 500) {
          queue.splice(0, batch.length);
          ingestStats.dropped += batch.length;
          persist();
        }
        return;
      }
      // 成功才删：失败留在队列里，下一轮再试。
      queue.splice(0, batch.length);
      const result = response?.json ?? {};
      ingestStats.sent += batch.length;
      ingestStats.lastAccepted = Number(result.accepted) || 0;
      ingestStats.lastDuplicates = Number(result.duplicates) || 0;
      ingestStats.lastUnbound = Number(result.unboundDropped) || 0;
      ingestStats.lastInternal = Number(result.internal) || 0;
      ingestStats.lastAt = Date.now();
      ingestStats.lastStatus = status;
      ingestStats.lastError = '';
      persist();
    } catch (error) {
      ingestStats.failed += 1;
      ingestStats.lastAt = Date.now();
      ingestStats.lastStatus = 0;
      ingestStats.lastError = String(error?.message ?? error);
    } finally {
      flushing = false;
    }
  }

  if (ingestConfig().enabled) {
    timer = setInterval(() => { flush().catch(() => {}); }, ingestConfig().flushIntervalMs);
    timer.unref?.();
  }

  // 页面接口：控制台插件的「界面」标签与测试按钮都打这里。
  ctx.console.route({
    method: 'GET',
    path: '/ping',
    handler: () => ({ json: { ok: true, plugin: ctx.id, version: ctx.version, at: new Date().toISOString() } }),
  });
  ctx.console.route({
    method: 'GET',
    path: '/status',
    handler: () => ({
      json: {
        ok: true,
        baseUrl,
        world,
        memory: { view, maxChars: injectMax, cached: recallCache.size },
        ingest: { ...ingestConfig(), pending: queue.length, ...ingestStats },
      },
    }),
  });

  return {
    hooks: {
      async onInbound({ key, text, userId, at, backfill }) {
        if (!key) return undefined;
        // 断线补收的消息时间戳已经失真（载荷里 at 是「现在」），且一次性可能几十条，
        // 写回会把这些旧对话全挤到当下；跳过但记数，方便确认「补收被放弃了多少」。
        if (backfill) {
          ingestStats.skippedBackfill += 1;
          return undefined;
        }
        enqueue({ key, role: 'user', text, ts: at, userId });
        const last = recallAt.get(key) ?? 0;
        if (recallCache.has(key) && Date.now() - last < RECALL_MIN_INTERVAL_MS) return undefined;
        try {
          await refreshRecall(key, text);
        } catch (error) {
          // soulkit 慢或停机：保留上一份，唤醒照常进行。
          ctx.log?.(`soulkit 记忆检索失败：${error?.message ?? error}`);
        }
        return undefined;
      },
      async onAfterSend({ key, text, ok }) {
        if (ok && key) enqueue({ key, role: 'assistant', text, ts: Date.now() });
        return undefined;
      },
      async onShutdown() {
        if (timer) clearInterval(timer);
        timer = null;
        await flush();
      },
    },
  };
}

function cardUrl(baseUrl, key) {
  const url = new URL(`${baseUrl}/api/persona/card`);
  url.searchParams.set('platform', 'qq');
  url.searchParams.set('key', soulkitKey(key));
  return url.href;
}
