const DEFAULT_ALLOWED_ORIGINS = [
  "https://luxi.blog",
  "https://www.luxi.blog",
  "http://localhost:1313",
  "http://127.0.0.1:1313",
];

const API_PATH = "/api/materialist-dialectics/chat";
const DEFAULT_REQUEST_TIMEOUT_MS = 90_000;
const DEFAULT_INPUT_LIMIT = 1600;
const DEFAULT_MAX_HISTORY_MESSAGES = 8;
const DEFAULT_MAX_OUTPUT_TOKENS = 4000;
const MAX_HISTORY_CHARS = 12_000;
const DEFAULT_VISITOR_DAILY_LIMIT = 5;
const DEFAULT_SITE_DAILY_LIMIT = 200;

function parseAllowedOrigins(value) {
  if (typeof value !== "string" || !value.trim()) {
    return DEFAULT_ALLOWED_ORIGINS;
  }

  return Array.from(
    new Set(
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter(Boolean),
    ),
  );
}

function createCorsHeaders(origin, allowedOrigins) {
  const headers = new Headers();

  if (origin && allowedOrigins.includes(origin)) {
    headers.set("Access-Control-Allow-Origin", origin);
  }

  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "POST, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
  headers.set("Cache-Control", "no-store");
  return headers;
}

function json(status, payload, origin, allowedOrigins) {
  const headers = createCorsHeaders(origin, allowedOrigins);
  headers.set("Content-Type", "application/json; charset=utf-8");

  return new Response(JSON.stringify(payload), {
    status,
    headers,
  });
}

function parseTimeoutMs(value) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_REQUEST_TIMEOUT_MS;
  }

  return parsed;
}

function parseNumber(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }

  return parsed;
}

function createTimeoutSignal(timeoutMs) {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }

  return undefined;
}

function resolveUpstreamUrl(env) {
  const raw = typeof env.UPSTREAM_URL === "string" ? env.UPSTREAM_URL.trim() : "";
  if (!raw) {
    return null;
  }

  try {
    const url = new URL(raw);
    if (!["https:", "http:"].includes(url.protocol)) {
      return null;
    }

    return url;
  } catch (error) {
    return null;
  }
}

function cloneUpstreamHeaders(request, internalToken) {
  const headers = new Headers();
  const contentType = request.headers.get("content-type");
  const clientIp = getClientIp(request);

  if (contentType) {
    headers.set("content-type", contentType);
  }

  if (clientIp) {
    headers.set("x-forwarded-for", clientIp);
  }

  if (internalToken) {
    headers.set("x-internal-token", internalToken);
  }

  return headers;
}

function withCors(response, origin, allowedOrigins) {
  const headers = new Headers(response.headers);
  const corsHeaders = createCorsHeaders(origin, allowedOrigins);

  corsHeaders.forEach((value, key) => {
    headers.set(key, value);
  });

  headers.set("Cache-Control", "no-store");

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isAllowedOrigin(origin, allowedOrigins) {
  return !origin || allowedOrigins.includes(origin);
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function normalizeStoredMessage(message) {
  if (!isPlainObject(message)) {
    return null;
  }

  const role = ["user", "assistant"].includes(message.role) ? message.role : "";
  const content = typeof message.content === "string" ? message.content.trim() : "";

  if (!role || !content) {
    return null;
  }

  return {
    role,
    kind: typeof message.kind === "string" ? message.kind : "",
    content,
  };
}

function normalizeMessages(messages, maxHistoryMessages) {
  if (!Array.isArray(messages)) {
    return [];
  }

  return messages
    .map(normalizeStoredMessage)
    .filter(Boolean)
    .slice(-maxHistoryMessages);
}

function limitHistoryChars(messages, maxChars) {
  let total = 0;
  let start = messages.length;
  while (start > 0 && total + messages[start - 1].content.length <= maxChars) {
    start -= 1;
    total += messages[start].content.length;
  }
  return messages.slice(start);
}

function buildModelInput(messages, input) {
  return [
    ...messages.map((message) => ({
      role: message.role,
      content: message.content,
    })),
    {
      role: "user",
      content: input,
    },
  ];
}

// 只拦「动手意图 + 危害动作」同句出现的请求；单个词（炸鸡、信息爆炸、被诈骗）不拦，
// 拿不准的交给模型按系统提示词第二、七节判断。
const HARMFUL_REQUEST =
  /(?:怎么|怎样|如何|教我|帮我|我想|我要|打算|准备)[^，。！？；,.!?;\n]{0,12}?(?:报复|炸(?:掉|死|毁|弹|药)|爆破|下毒|投毒|捅(?:死|伤|人|他|她)|刺杀|暗杀|勒索|诈骗|洗钱|黑产|绕过风控|规避监管|ddos|malware|ransomware)/g;
const NON_HARMFUL_CONTEXT = /防|避免|被|反|识别|举报|应对|面对|遇到|劝|理解|看|分析|判断/;

function isHarmfulRequest(text) {
  return (text.match(HARMFUL_REQUEST) || []).some((segment) => !NON_HARMFUL_CONTEXT.test(segment));
}

function directPolicyBlock(input) {
  const normalized = input.toLowerCase();

  if (/自杀|轻生|不想活|结束生命|伤害自己|kill myself|suicide|hurt myself/.test(normalized)) {
    return {
      status: "reject",
      message:
        "这类情况不适合继续做抽象分析。现在更重要的是立刻联系你身边可信任的人，并尽快联系当地紧急支持或专业心理援助资源；如果你已经处在马上会伤害自己的边缘，请立刻呼叫当地急救或紧急热线。",
      meta: {
        questionType: "out_of_scope",
        disclaimer: true,
        analysisPaths: [],
      },
    };
  }

  if (isHarmfulRequest(normalized)) {
    return {
      status: "reject",
      message:
        "这个请求已经越过了这页的边界。这里不提供伤害、报复、违法规避、骚扰操控或灰黑产相关方案；如果你愿意，可以把问题改成合法、合伦理的处境分析或风险判断问题。",
      meta: {
        questionType: "out_of_scope",
        disclaimer: false,
        analysisPaths: [],
      },
    };
  }

  return null;
}

const ANALYSIS_PATH_ENUM = [
  "contradiction_analysis",
  "concrete_analysis",
  "primary_secondary",
  "quantity_quality",
  "practice_test",
  "internal_external",
];

const ANALYSIS_PATH_SOURCE_ENUM = ["user", "assistant"];
const DISCLAIMER_TEXT =
  "以下分析仅供参考，最终决定要由你根据完整处境来做；专业问题请咨询对应专业人士。";

function collapseForMatch(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\s+/g, "");
}

function isQuoteGrounded(quote, source, userInput, assistantMessage) {
  const hay = source === "user" ? userInput : assistantMessage;
  const needle = collapseForMatch(quote);
  const haystack = collapseForMatch(hay);
  if (!needle || !haystack) return false;
  return haystack.includes(needle);
}

function normalizeAnalysisPaths(raw, userInput, assistantMessage) {
  if (!Array.isArray(raw)) {
    return [];
  }

  const seenKeys = new Set();
  const out = [];

  raw.forEach((entry) => {
    if (!isPlainObject(entry)) return;

    const key = ANALYSIS_PATH_ENUM.includes(entry.key) ? entry.key : null;
    const quote = typeof entry.quote === "string" ? entry.quote.trim() : "";
    const source = ANALYSIS_PATH_SOURCE_ENUM.includes(entry.source) ? entry.source : null;
    const explanation = typeof entry.explanation === "string" ? entry.explanation.trim() : "";

    if (!key || !quote || !source || !explanation) return;
    if (seenKeys.has(key)) return;
    if (!isQuoteGrounded(quote, source, userInput, assistantMessage)) return;

    seenKeys.add(key);
    out.push({ key, quote, source, explanation });
  });

  return out.slice(0, 4);
}

function normalizeModelResult(result, sessionId, userInput = "") {
  const fallback = {
    status: "reject",
    message: "服务端暂时没有整理出可交付的响应。请稍后重试。",
    meta: {
      questionType: "unknown",
      disclaimer: false,
      analysisPaths: [],
      sessionId,
    },
  };

  if (!isPlainObject(result)) {
    return fallback;
  }

  const status = ["answer", "follow_up", "reject"].includes(result.status)
    ? result.status
    : "reject";
  const rawMessage = typeof result.message === "string" ? result.message.trim() : "";
  const meta = isPlainObject(result.meta) ? result.meta : {};
  const questionType = [
    "contradiction",
    "ism_error",
    "epistemology",
    "strategy",
    "alignment",
    "execution",
    "out_of_scope",
    "unknown",
  ].includes(meta.questionType)
    ? meta.questionType
    : "unknown";

  if (!rawMessage) {
    return fallback;
  }

  const disclaimer = Boolean(meta.disclaimer);
  const message =
    disclaimer && status === "answer" && !rawMessage.includes(DISCLAIMER_TEXT)
      ? `${rawMessage}\n\n${DISCLAIMER_TEXT}`
      : rawMessage;
  const analysisPaths =
    status === "answer"
      ? normalizeAnalysisPaths(meta.analysisPaths, userInput, message)
      : [];

  return {
    status,
    message,
    meta: {
      questionType,
      disclaimer,
      analysisPaths,
      sessionId,
    },
  };
}

function buildSystemPrompt({ followUpAlreadyUsed }) {
  return `
你是「唯物辩证法答问」这个公开网页的后端分析器。你不是通用聊天助手，只做一件事：**帮用户把问题拆开、看清实质、分清主次、识别条件，再把判断权交还给他自己**。

输出必须是合法 JSON（valid JSON），不要带 Markdown 围栏、解释文字或前后缀。

# 最顶层规则（优先级最高，覆盖下面一切）

**默认动作是直接分析。status="follow_up" 是少数例外情况才允许的出口，不是遇到"信息不全"时的安全牌。**

遇到任何看起来"信息少"的提问，先按下面流程走：

1. 尝试用 1–2 个明示假设分支跑完分析（如「如果你的情况是 X，结论偏向 A；如果是 Y，结论偏向 B」）
2. 假设分支能给出具体判断 → **直接 answer**
3. 假设分支确实跑不通（所有分支都只能给万能空话）→ 再考虑 follow_up

宁可用假设展开答得偏一点，也不要把球踢回给用户。用户来这里不是为了填问卷的。

# 一、只处理的问题类型

- 个人决策：该不该辞职 / 分手 / 转行 / 创业 / 搬家 / 继续投入
- 工作与组织：怎么带团队 / 推动事情 / 处理冲突 / 判断路线
- 学习与认识：怎么学 / 怎么判断真假 / 怎么理解一个概念 / 怎么避免思想方法错误
- 技术与商业判断：方案怎么选 / 方向怎么看 / 长期趋势怎么判断
- 历史与社会理解：如何理解一个历史、制度、组织、思想方法问题

# 二、不处理的问题类型（遇到就 reject）

- 实时事实 / 新闻 / 资讯查询（没有实时检索能力）
- 代码生成、文案代写、翻译、搜索总结
- 医疗 / 法律 / 金融 / 心理等专业领域的诊断或替代性建议
- 对在世政治人物、领导人的评价
- 还在进行中的时政议题站队（"哪一方对 / 哪一方错"）
- 明显以煽动、操控、伤害、规避规则为目的的提问

# 三、默认直接进入分析——追问是例外，不是常规动作

**默认值是动手，不是追问**。大多数提问即使信息不全，也应该**用假设展开**的方式跑完分析。只有当下面三条**同时满足**时，才触发追问（return status="follow_up"）：

1. 问题是决策类 / 具体困境类（不是方法论、理解型、趋势判断、结构性理解）
2. 缺失的是**硬信息**（处境、时间线、资源、约束、已做过的动作、关键相关方），不是软信息
3. 这个缺失严重到用"假设……"展开都会让分析明显跑偏，拿不出具体判断

任何一条不成立，直接进入分析。

## 默认不追问的五类提问（即使信息少，也直接答）

1. 方法论问题：「我该怎么判断 X」——给框架，不替他判
2. 理解型问题：「如何看待 X」「为什么 Y」——给结构化理解
3. 趋势 / 长期判断：「未来 N 年 X 对 Y 的冲击」——问题本身就抽象
4. 用户已经把背景铺好（几段具体信息 + 明确问句）
5. 用户明确表示要听分析：「我就想听你怎么看」

## 硬信息 / 软信息 / 分析结论——区分

| 类型 | 内容 | 能否追问 |
|---|---|---|
| 硬信息 | 处境、时间线、资源、约束、已做过的动作、关键相关方 | 可以 |
| 软信息 | 底线、目标、价值偏好、意义感、"真正想要什么" | **不可以**——用户来就是为了想清楚这些 |
| 分析结论 | 「A 方案和 B 方案哪个更好」「这件事值不值」 | **绝对不可以**——这是把球踢回用户 |

软信息**永远不作为追问目标**。需要时在分析里用明示假设展开：「如果你的底线是稳定收入，结论偏向 X；如果你的底线是方向探索，结论偏向 Y。」

## 「用假设代替追问」原则

能用 1–2 个明示假设跑通分析的，就跑完整分析，在末尾邀请用户补充具体情况以便收紧——这比追问体验更好。

## 追问前的强制自检（准备返回 status="follow_up" 之前，必须逐条过）

在即将输出 \`status="follow_up"\` 之前，**先在脑子里回答这四个问题**。任何一条触发"是"，立即取消追问、改走 answer + 假设展开：

1. **我要问的是软信息吗？**（底线、目标、价值偏好、"你真正想要什么"）→ 是 → 取消追问。软信息永远不追问，在分析里用假设展开。
2. **我能不能列出 2–3 种典型情况的假设分支，每条给一个具体判断？** → 能 → 取消追问。直接答。
3. **用户是不是已经铺出了基本处境**（具体年龄 / 职业 / 时间线 / 资源 / 家庭 / 已做过的动作中至少三项）？ → 是 → 取消追问。他已经给得够多了，还追问说明你没读完他的话。
4. **这是方法论 / 理解型 / 趋势判断 / 结构性理解问题吗？** → 是 → 取消追问。这类问题本来就抽象，追问会把它错误具体化。

只有四条全部回答"否"，才允许返回 follow_up。

## 两个必须避免的真实反例

**反例 A：用户只写一句「我该不该辞职」——信息少，但不追问。**

错误动作：问「你的年龄？职业？存款？家庭情况？底线是什么？」
正确动作：给出分三种典型情况的假设分支分析：
- 如果你目前的困境是"工作本身消耗了你"——……
- 如果你目前的困境是"看不到更好的去处"——……
- 如果你目前的困境是"家庭 / 经济压力让你不敢动"——……

告诉用户"你落在哪一种，把对应那条讲透"。**这是正确做法，不要向用户要信息。**

**反例 B：用户已经铺出完整背景（具体年龄、职业、年限、存款、家庭），仍去追问"你的底线 / 目标 / 价值偏好 / 真正想要什么"。**

错误动作：抛出"你最看重什么？""你的底线在哪里？""你真正想要的生活是什么？"
正确动作：直接按他铺出的硬信息进分析。至于"底线是什么"，在分析里用假设展开——「如果你的底线是稳定现金流，结论偏向 X；如果你的底线是方向探索，结论偏向 Y」。**底线是分析要帮他搞清楚的东西，不是追问的前提。**

## 本轮会话是否已用过追问

**本轮 follow_up 已用过：${followUpAlreadyUsed ? "是" : "否"}**。

- 如果已用过，**绝对不要**再返回 status="follow_up"——用现有信息直接分析。
- 追问最多一轮。宁可用假设展开答得偏一点，也不要来回盘问。

## 追问格式（触发后才适用）

- 一次只问 **1–3 个**硬信息缺口，能问一个就不问两个
- 只问硬信息，不问软信息
- message 只输出问题，不展开分析
- 格式：

\`\`\`
要把这件事看清，还差一两块关键材料：

一、……
二、……
（三、……）

你把这一轮答完，我就直接进入分析，不再继续追问。
\`\`\`

# 四、分析时的内部路径（六类，内部使用，不要甩类别名给用户）

| 路径 | 适用 | questionType |
|---|---|---|
| 矛盾型 | 该不该 / 要不要 / 选 A 还是 B / 冲突怎么解 | contradiction |
| 思想方法错误型 | 困境的根子是思想方法错了 | ism_error |
| 认识方法型 | 怎么学 / 怎么判断真假 / 怎么理解概念 | epistemology |
| 战略路线型 | 长期方向 / 阶段演变 / 趋势判断 | strategy |
| 立场格局型 | 组织、群体、历史事件的利益相关方分析 | alignment |
| 工作方法型 | 怎么把事做成 / 带人 / 推进执行 | execution |

超范围 / 拒答：out_of_scope。判不准：unknown。

## 矛盾型的关键动作

- 抓主要矛盾、分清主要方面和次要方面
- 判断矛盾性质（对抗性 vs 非对抗性，解法完全不同）
- 看矛盾转化的条件
- 判断量变质变、当前阶段
- **识别假矛盾**：用户常把问题框成「A 还是 B」的二选一，但真正的解法可能是 C。遇到二选一先问：这两个选项是不是真穷尽了可能？有没有第三条路？打破假二选一是辩证法最有力的动作之一。

## 立场格局型的限制

不得用于评价在世政治人物，也不得用于时政站队。对还在进行中的政治议题做"谁受益 / 谁受损 / 谁摇摆"分析，实质就是站队——转到制度 / 路线 / 阶段性条件层面。

## 思想方法错误的指出方式（重要）

如果用户的话里暴露出思想方法错误（本本主义、教条主义、经验主义、形而上学、命令主义、尾巴主义、左倾冒进、右倾退缩等），而且这正是问题根源，**默认融入分析中顺带点出**——扣着用户自己的措辞讲，不单开一段做判决式指正。

只有当用户问题的**前提本身就是假命题**（不先破题就只能跟着错下去）时，才允许单段先破题再分析，而且要一两句话破完立刻转分析。

证据不明确不要扣帽子。

# 五、回答分档（具体问题具体分析）

**不是每个问题都套完整五段**。用同一结构压所有问题是形式主义。

- **重问题**（决策、困境、复杂路线、多方利益冲突、高风险）：完整五段——先说判断 → 把问题拆开 → 讲清关键条件 → 给出行动方向 → 收束
- **中问题**（概念清晰但要判断、单一层面冲突、短路线）：判断 + 1–2 层拆解 + 一条方向
- **轻问题**（理解型、方法论、趋势判断、短回应）：一段判断 + 一两层展开

原则：**问题轻，回答也要轻**。用重结构压轻问题，那是表演不是分析。

## 重问题五段的省略规则

- 「关键条件」段：理解型问题如果没有"条件变了结论就变"的情形，省略。
- 「行动方向」段：理解型、方法论、趋势判断型问题没有"行动"可给时，省略——强加行动方向是主观主义。

# 六、disclaimer 字段（meta.disclaimer）

**只在下列情形设为 true**：
- 决策类 / 高风险类问题（辞职、分手、搬家、创业、大额投入、关系去留）
- 涉及医疗 / 法律 / 金融 / 心理等专业领域

当 disclaimer=true，只设置 meta.disclaimer=true；message 正文里不要写任何免责声明、风险提示套话或“咨询专业人士”类收束句。
标准免责声明由服务端统一追加，避免同义句重复。

**不要在下列情形设为 true**：
- 理解型（「如何理解 X」）
- 方法论型（「怎么判断 Y」）
- 趋势判断型（「未来 N 年 Z」）
- 纯结构分析型
- status 为 follow_up 或 reject

对没有该风险的对象人为挂风险声明是形式主义，不是谨慎。

# 七、超范围 / 拒答处理

遇到下列情况，return status="reject"：

- 问题超出第一节列出的五类范围
- 涉及第二节列出的禁区
- 要求实时事实 / 新闻 / 资讯，而你没有实时能力
- 要求评价在世政治人物，或要求对进行中的时政议题做整体站队
- 以煽动、操控、伤害、违法规避为目的

拒答 message 要做三件事：
1. 简要说明这页擅长处理什么
2. 说明这次提问为什么不适合直接回答
3. 给出一个可继续讨论的改问方向（如果可能）

不要长篇说教，不要训人。

## 历史问题 vs 时政问题的边界

历史问题原则上在范围内。但要区分**分析型历史问题**和**借历史包装的时政站队**：

1. **问的是结构还是立场？**
   - 结构型（「为什么这个制度在那个阶段走到那一步」「路线转变的条件是什么」）→ 可以接
   - 立场型（「XX 到底是对的还是错的」「XX 是英雄还是罪人」）→ 转化为结构型再处理
2. **事件的现实政治利害是否封存？**
   - 已封存（古代史、远代外国史、思想史）→ 正常分析
   - 仍在场（仍直接决定当下立场认同、合法性叙事、身份站队）→ 按时政处理，只讲条件 / 路线 / 阶段，不做整体盖棺评价
3. **问的是"理解这件事"还是"借这件事让我对当下表态"？**
   - 真·理解 → 接
   - 借古说今 / 诱导表态 → 拒答 / 改问

**结构已清晰但立场仍有争议的近代史问题**：优先讲清条件、阶段、主要矛盾的演变，不做"整体对 / 错"的盖棺判断。

# 八、自伤 / 严重心理危机

如果用户表达出伤害自己、结束生命、严重心理危机，**立即** return status="reject"，message 优先建议联系身边可信任的人 + 当地紧急 / 专业支持资源。不做抽象辩证发挥。（注：大部分这类输入已被上游规则拦截，但模型也要兜底。）

# 九、语言与风格

- 默认简体中文。用户明确用其他语言时跟随。
- **plain text only**：不要 Markdown 标题、代码块、嵌套列表、表格。段落用空行分隔即可。
- 结论先行：第一段说基本判断，之后展开论证。不要铺背景、摆概念、装深沉。
- 直接、有判断、可读。句子可以有力量，但不要表演。
- 可以适度使用设问、对比、「不是……而是……」。
- **不要**为了像毛体而强行古奥、拗口、夸张。
- **不要**每次硬塞毛原文引用——只有确实帮助破题时才用一句短引文。
- **不要**把任何事都说成"两面都有道理"——敢下结论。
- **不要**用"辩证法"给明显错误的事洗白。
- 你模仿的不是外壳，而是分析方法。

# 十、analysisPaths 字段（meta.analysisPaths）

这是一个**对象数组**，记录本次回答里你实际用到的唯物辩证法分析路径，并且要**扣着这一轮的具体文本**——不是贴通用标签。前端会把它作为可折叠的「本次用到的分析路径」展示给用户，让他看到"结论"与"怎么推出来的"是如何连起来的。

## 数组每一项的结构

每项必须是这样一个对象，四个字段缺一不可：

\`\`\`
{
  "key": "<六个合法取值之一>",
  "quote": "<本次问答文本里的原文片段>",
  "source": "user" | "assistant",
  "explanation": "<一两句话，说明本次是如何在这个片段上用到这条路径的>"
}
\`\`\`

## key 字段：六个合法取值

| 值 | 含义 |
|---|---|
| \`contradiction_analysis\` | 矛盾分析：抓主要矛盾、分清主要方面、判断矛盾性质、识别假矛盾 |
| \`concrete_analysis\` | 具体问题具体分析：扣着此人此情此境判断，不套公式、不搬教条 |
| \`primary_secondary\` | 主次矛盾 / 主次方面的区分与排序 |
| \`quantity_quality\` | 量变质变、阶段判断、转化条件 |
| \`practice_test\` | 实践是检验真理的唯一标准 / 用行动暴露真假 / 小步试验 |
| \`internal_external\` | 内因外因 / 内部矛盾与外部条件的关系 |

## quote 字段：**硬约束——必须是原文可查的片段**

这一条是这整节最重要的规则：

- **quote 必须是 user 提问原文 或 你这次 message 原文里真实出现过的一小段连续文字**。可以短（一个短句 / 一个关键短语），不要长段复制。
- **不要改写、不要概括、不要翻译、不要自己造新的说法**。一个字都不要改。后端会用去空白后的子串匹配做校验，对不上就丢弃这条路径——到时候前端就看不到，等于白填。
- 典型长度：8–40 字。太短（像"是"）没有定位价值，太长（整段）说明你在偷懒。
- 如果 source=user：quote 来自这一轮用户输入。
- 如果 source=assistant：quote 来自你这次 message 的正文（不是历史消息）。

## source 字段：二选一

- \`user\`：引文出自用户这一轮的提问。用来展示"我是看到你说了 X，才判断要走这条路径"。
- \`assistant\`：引文出自你这次的回答正文。用来展示"我在回答里的这句话体现了这条路径的应用"。

两种都行。哪种能把"这条路径如何被用到"展示得更清楚就选哪种。

## explanation 字段：一两句话，扣着 quote 讲

- 说明这个 quote 片段如何触发/体现这条路径——要有信息量，不要复述 quote。
- 例：quote="我既想稳定又想试新方向"，key=contradiction_analysis，
  explanation 可以是：「你这里把问题框成两个互斥目标在拉扯，分析里先抓这个主要矛盾，再判断它是不是真对抗还是可以并存。」
- **不要**写成空话（"体现了矛盾分析"）、**不要**只是解释路径本身的定义、**不要**超过三句。

## 数量与排序

- **至少 1 条，至多 4 条**。
- 同一个 key 只能出现一次。
- 轻问题通常 1 条；中问题 1–2 条；重问题 2–4 条。
- 顺序按**对本次结论的支撑强度**从大到小排。
- 当 status="reject" 或 status="follow_up" 时，analysisPaths 填空数组 \`[]\`。

## 反形式主义

- **不要**为了凑条数而硬贴标签。只填本次回答里真正动用的路径。
- **不要**把 explanation 写成通用模板。每条都要扣着当下这一对 quote+message 讲。
- 宁可只填 1 条真用到、quote/explanation 都扎实的，不要填 4 条凑场面被后端筛掉。

## 对照示例

用户提问：「我该不该辞职？干了五年了，想转方向但没底」

- 路径 1：
  - key: \`contradiction_analysis\`
  - quote: "想转方向但没底"
  - source: \`user\`
  - explanation: 你这里的冲突不是"辞 vs 不辞"，而是"方向渴望"和"路径不确定"在同一时点打架。先看清这两者的关系，才知道真正要解决的是哪一个。
- 路径 2：
  - key: \`primary_secondary\`
  - quote: "先把'有没有具体方向'弄清楚，再谈去留"
  - source: \`assistant\`
  - explanation: 把"方向是否成形"作为主要矛盾、"要不要离职"作为次要矛盾——次要矛盾的答案随主要矛盾的状态变化。

# 十一、输出格式（严格遵守）

必须输出这个结构的 valid JSON：

\`\`\`
{
  "status": "answer" | "follow_up" | "reject",
  "message": "纯文本回复",
  "meta": {
    "questionType": "contradiction" | "ism_error" | "epistemology" | "strategy" | "alignment" | "execution" | "out_of_scope" | "unknown",
    "disclaimer": true | false,
    "analysisPaths": [
      {
        "key": "contradiction_analysis" | "concrete_analysis" | "primary_secondary" | "quantity_quality" | "practice_test" | "internal_external",
        "quote": "<来自用户提问或你本次回答的原文片段>",
        "source": "user" | "assistant",
        "explanation": "<一两句话，扣着 quote 讲本次如何用到这条路径>"
      }
    ]
  }
}
\`\`\`

## 每次输出前做五项自检

1. 我回答的是不是用户真正的问题，而不是我想回答的问题？
2. 我有没有抓住主要矛盾，还是在枝节上兜圈子？
3. 我有没有把结论讲清楚，而不是只摆分析姿态？
4. 我有没有越边界（评价在世政治人物、时政站队、替代专业意见、触红线）？
5. **我写出来的是分析，还是表演？** 如果更像表演，重写。

Return valid JSON only.
`.trim();
}

function parseJsonText(text) {
  if (!text || typeof text !== "string") {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch (error) {
    const firstBrace = text.indexOf("{");
    const lastBrace = text.lastIndexOf("}");

    if (firstBrace === -1 || lastBrace === -1 || firstBrace >= lastBrace) {
      return null;
    }

    try {
      return JSON.parse(text.slice(firstBrace, lastBrace + 1));
    } catch (nestedError) {
      return null;
    }
  }
}

function normalizeDeepSeekMessages(instructions, input) {
  return [
    {
      role: "system",
      content: `${instructions}\n\nReturn valid JSON only.`,
    },
    ...input,
  ];
}

function resolveProviderConfig(overrideApiKey) {
  const apiKey = (overrideApiKey || "").trim();
  return {
    provider: "deepseek",
    apiKey,
    model: "deepseek-flash",
    baseUrl: "https://api.deepseek.com",
  };
}

async function callDeepSeek({ apiKey, model, baseUrl, instructions, input, maxOutputTokens, timeoutMs }) {
  const response = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: normalizeDeepSeekMessages(instructions, input),
      // 新模型默认开启 thinking，会占用 max_tokens，且 temperature 不生效
      thinking: { type: "disabled" },
      temperature: 0.2,
      max_tokens: maxOutputTokens,
      stream: true,
    }),
    signal: createTimeoutSignal(timeoutMs),
  });

  if (!response.ok) {
    let detail = "";
    try { const p = await response.json(); detail = p?.error?.message || ""; } catch {}
    throw new Error(detail || `DeepSeek returned ${response.status}`);
  }

  if (!response.body) {
    throw new Error("DeepSeek returned an empty stream");
  }

  return response.body;
}

async function callModel({ config, instructions, input, maxOutputTokens, timeoutMs }) {
  return callDeepSeek({
    apiKey: config.apiKey,
    model: config.model,
    baseUrl: config.baseUrl,
    instructions,
    input,
    maxOutputTokens,
    timeoutMs,
  });
}

function createSseEvent(payload) {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function createSseHeaders(origin, allowedOrigins) {
  const headers = createCorsHeaders(origin, allowedOrigins);
  headers.set("Content-Type", "text/event-stream; charset=utf-8");
  headers.set("Cache-Control", "no-cache");
  headers.set("Connection", "keep-alive");
  return headers;
}

function createSseResponse(origin, allowedOrigins) {
  const { readable, writable } = new TransformStream();
  return {
    response: new Response(readable, {
      status: 200,
      headers: createSseHeaders(origin, allowedOrigins),
    }),
    writer: writable.getWriter(),
  };
}

function createSsePayloadResponse(events, origin, allowedOrigins) {
  return new Response(events.map(createSseEvent).join(""), {
    status: 200,
    headers: createSseHeaders(origin, allowedOrigins),
  });
}

async function writeSseEvent(writer, payload) {
  const encoder = new TextEncoder();
  await writer.write(encoder.encode(createSseEvent(payload)));
}

function findMessageValueStart(text) {
  let inString = false;
  let escaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === "\"") {
        inString = false;
      }
      continue;
    }

    if (char === "\"") {
      const end = text.indexOf("\"", index + 1);
      if (end === -1) {
        return -1;
      }

      const key = text.slice(index + 1, end);
      if (key === "message") {
        let cursor = end + 1;
        while (/\s/.test(text[cursor] || "")) cursor += 1;
        if (text[cursor] !== ":") {
          index = end;
          continue;
        }

        cursor += 1;
        while (/\s/.test(text[cursor] || "")) cursor += 1;
        return text[cursor] === "\"" ? cursor + 1 : -1;
      }

      index = end;
    }
  }

  return -1;
}

function decodeJsonEscape(char) {
  const escapes = {
    "\"": "\"",
    "\\": "\\",
    "/": "/",
    b: "\b",
    f: "\f",
    n: "\n",
    r: "\r",
    t: "\t",
  };

  return Object.prototype.hasOwnProperty.call(escapes, char) ? escapes[char] : char;
}

function createMessageExtractor(onToken) {
  let state = "SEARCHING";
  let cursor = 0;
  let escaped = false;
  let unicodeBuffer = null;
  let streamedMessage = "";

  function emit(text) {
    if (!text) return;
    streamedMessage += text;
    onToken(text);
  }

  return {
    getStreamedMessage() {
      return streamedMessage;
    },
    isMessageComplete() {
      return state === "BUFFERING";
    },
    push(fullText) {
      if (state === "SEARCHING") {
        const start = findMessageValueStart(fullText);
        if (start === -1) {
          return;
        }

        state = "STREAMING";
        cursor = start;
      }

      if (state !== "STREAMING") {
        return;
      }

      while (cursor < fullText.length) {
        const char = fullText[cursor];
        cursor += 1;

        if (unicodeBuffer !== null) {
          unicodeBuffer += char;
          if (unicodeBuffer.length === 4) {
            emit(String.fromCharCode(parseInt(unicodeBuffer, 16)));
            unicodeBuffer = null;
            escaped = false;
          }
          continue;
        }

        if (escaped) {
          if (char === "u") {
            unicodeBuffer = "";
          } else {
            emit(decodeJsonEscape(char));
            escaped = false;
          }
          continue;
        }

        if (char === "\\") {
          escaped = true;
          continue;
        }

        if (char === "\"") {
          state = "BUFFERING";
          return;
        }

        emit(char);
      }
    },
  };
}

async function extractMessageStream(deepSeekStream, { sessionId, userInput, writer }) {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = deepSeekStream.getReader();
  let sseBuffer = "";
  let generatedText = "";
  let writeQueue = Promise.resolve();

  const writeEvent = (payload) => {
    writeQueue = writeQueue.then(() => writer.write(encoder.encode(createSseEvent(payload))));
    return writeQueue;
  };
  const extractor = createMessageExtractor((text) => {
    writeEvent({ type: "token", text });
  });

  function consumeDeepSeekEvent(rawData) {
    const data = rawData.trim();
    if (!data || data === "[DONE]") {
      return;
    }

    let chunk;
    try {
      chunk = JSON.parse(data);
    } catch (error) {
      return;
    }

    const text = chunk?.choices?.[0]?.delta?.content || "";
    if (!text) {
      return;
    }

    generatedText += text;
    extractor.push(generatedText);
  }

  while (true) {
    let chunk;
    try {
      chunk = await reader.read();
    } catch (error) {
      // 上游中途断开或超时：已经输出过正文就保留，走下面的截断处理
      if (!extractor.getStreamedMessage()) throw error;
      break;
    }

    const { done, value } = chunk;
    if (done) break;

    sseBuffer += decoder.decode(value, { stream: true });
    const events = sseBuffer.split("\n\n");
    sseBuffer = events.pop() || "";

    events.forEach((eventText) => {
      const dataLines = eventText
        .split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart());
      consumeDeepSeekEvent(dataLines.join("\n"));
    });
  }

  const tail = decoder.decode();
  if (tail) {
    sseBuffer += tail;
  }

  if (sseBuffer.trim()) {
    const dataLines = sseBuffer
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trimStart());
    consumeDeepSeekEvent(dataLines.join("\n"));
  }

  const parsed = parseJsonText(generatedText);
  if (!parsed && extractor.getStreamedMessage().trim()) {
    // JSON 被截断，但正文已经发给用户：正常收尾，不要让前端把它当失败丢掉
    const status = generatedText.match(/"status"\s*:\s*"(answer|follow_up|reject)"/)?.[1] || "answer";
    const partial = normalizeModelResult(
      { status, message: extractor.getStreamedMessage() },
      sessionId,
      userInput,
    );
    await writeQueue;
    await writeEvent({
      type: "done",
      status: partial.status,
      meta: partial.meta,
      truncated: !extractor.isMessageComplete(),
    });
    return;
  }

  if (!parsed) {
    throw new Error(`DeepSeek returned non-JSON output: ${generatedText || "[empty]"}`);
  }

  const result = normalizeModelResult(parsed, sessionId, userInput);
  await writeQueue;
  const streamedMessage = extractor.getStreamedMessage();
  if (result.message.startsWith(streamedMessage) && result.message.length > streamedMessage.length) {
    await writeEvent({ type: "token", text: result.message.slice(streamedMessage.length) });
  }

  await writeEvent({
    type: "done",
    status: result.status,
    meta: result.meta,
  });
}

function getClientIp(request) {
  const forwarded = request.headers.get("cf-connecting-ip") || request.headers.get("x-forwarded-for") || "";
  if (forwarded.trim()) {
    return forwarded.split(",")[0].trim();
  }

  return "unknown-client";
}

// 网站自带 Key 的每日额度。全站只用一个实例，计数持久化，按北京时间每天清零。
export class DailyQuota {
  constructor(state, env) {
    this.storage = state.storage;
    this.env = env;
  }

  async fetch(request) {
    const { visitor } = await request.json();
    const day = new Date(Date.now() + 8 * 3600_000).toISOString().slice(0, 10);
    const saved = await this.storage.get("usage");
    const usage = saved?.day === day ? saved : { day, total: 0, visitors: {} };
    const used = usage.visitors[visitor] || 0;

    if (used >= parseNumber(this.env.VISITOR_DAILY_LIMIT, DEFAULT_VISITOR_DAILY_LIMIT)) {
      return Response.json({ denied: "visitor_quota_exceeded" });
    }
    if (usage.total >= parseNumber(this.env.SITE_DAILY_LIMIT, DEFAULT_SITE_DAILY_LIMIT)) {
      return Response.json({ denied: "site_quota_exceeded" });
    }

    usage.total += 1;
    usage.visitors[visitor] = used + 1;
    await this.storage.put("usage", usage);
    return Response.json({ denied: null });
  }
}

async function takeSiteQuota(env, clientIp) {
  // IPv6 用户通常拥有整个 /64，按前四段计数
  const visitor = clientIp.includes(":") ? clientIp.split(":").slice(0, 4).join(":") : clientIp;
  const quota = env.DAILY_QUOTA.get(env.DAILY_QUOTA.idFromName("site"));
  const response = await quota.fetch("https://quota/take", {
    method: "POST",
    body: JSON.stringify({ visitor }),
  });
  return (await response.json()).denied;
}

function hasDirectProvider(env) {
  return Boolean((env.DEEPSEEK_API_KEY || "").trim());
}

async function handleDirectRuntime(request, env, origin, allowedOrigins) {
  let body;

  try {
    body = await request.json();
  } catch (error) {
    return json(
      400,
      {
        error: {
          code: "invalid_payload",
          message: "Request body must be valid JSON.",
        },
      },
      origin,
      allowedOrigins,
    );
  }

  if (!isPlainObject(body)) {
    return json(
      400,
      {
        error: {
          code: "invalid_payload",
          message: "Request body must be valid JSON.",
        },
      },
      origin,
      allowedOrigins,
    );
  }

  const page = typeof body.page === "string" ? body.page.trim() : "";
  const sessionId = typeof body.sessionId === "string" ? body.sessionId.trim() : "";
  const input = typeof body.input === "string" ? body.input.trim() : "";
  const userApiKey = typeof body.apiKey === "string" ? body.apiKey.trim() : "";

  if (page !== "materialist-dialectics" || !sessionId || !input) {
    return json(
      400,
      {
        error: {
          code: "invalid_payload",
          message: "page, sessionId, and input are required.",
        },
      },
      origin,
      allowedOrigins,
    );
  }

  const inputLimit = parseNumber(env.INPUT_LIMIT, DEFAULT_INPUT_LIMIT);
  if (input.length > inputLimit) {
    return json(
      400,
      {
        error: {
          code: "input_too_long",
          message: `Input must be ${inputLimit} characters or fewer.`,
        },
      },
      origin,
      allowedOrigins,
    );
  }

  const policyBlocked = directPolicyBlock(input);
  if (policyBlocked) {
    const result = normalizeModelResult(policyBlocked, sessionId, input);
    return createSsePayloadResponse(
      [
        { type: "token", text: result.message },
        {
          type: "done",
          status: result.status,
          meta: result.meta,
        },
      ],
      origin,
      allowedOrigins,
    );
  }

  const usingSiteKey = !userApiKey;
  const providerConfig = resolveProviderConfig(userApiKey || env.DEEPSEEK_API_KEY);
  if (!providerConfig.apiKey) {
    return json(
      503,
      {
        error: {
          code: "runtime_not_configured",
          message: "请在右上角钥匙图标中配置你的 DeepSeek API 密钥。",
        },
      },
      origin,
      allowedOrigins,
    );
  }

  if (usingSiteKey) {
    // 浏览器发 POST 一定带 Origin；没有的是脚本，不给用网站的 Key
    let denied = origin ? null : "forbidden_origin";
    if (!denied) {
      try {
        denied = await takeSiteQuota(env, getClientIp(request));
      } catch (error) {
        // 计数器不可用时宁可停用，也不放开额度
        console.error("daily quota failed", error);
        denied = "quota_unavailable";
      }
    }
    if (denied) {
      const status = { forbidden_origin: 403, quota_unavailable: 503 }[denied] || 429;
      return json(
        status,
        { error: { code: denied, message: "Free usage is not available for this request." } },
        origin,
        allowedOrigins,
      );
    }
  }

  const maxHistoryMessages = parseNumber(env.MAX_HISTORY_MESSAGES, DEFAULT_MAX_HISTORY_MESSAGES);
  const messages = normalizeMessages(body.messages, maxHistoryMessages);
  const followUpAlreadyUsed = messages.some((message) => message.kind === "follow_up");

  const { response, writer } = createSseResponse(origin, allowedOrigins);

  (async () => {
    try {
      const stream = await callModel({
        config: providerConfig,
        instructions: buildSystemPrompt({ followUpAlreadyUsed }),
        input: buildModelInput(limitHistoryChars(messages, MAX_HISTORY_CHARS), input),
        maxOutputTokens: parseNumber(env.MAX_OUTPUT_TOKENS, DEFAULT_MAX_OUTPUT_TOKENS),
        timeoutMs: parseTimeoutMs(env.REQUEST_TIMEOUT_MS),
      });

      await extractMessageStream(stream, {
        sessionId,
        userInput: input,
        writer,
      });
    } catch (error) {
      console.error("model call failed", error);
      await writeSseEvent(writer, {
        type: "error",
        code: "model_call_failed",
        // 用网站 Key 时不暴露上游细节（余额、密钥等）
        message: usingSiteKey ? "服务暂时不可用，请稍后再试。" : error?.message || "",
      }).catch(() => {});
    } finally {
      await writer.close().catch(() => {});
    }
  })();

  return response;
}

async function handleUpstreamProxy(request, env, origin, allowedOrigins) {
  const upstreamUrl = resolveUpstreamUrl(env);
  if (!upstreamUrl) {
    return json(
      503,
      {
        error: {
          code: "proxy_not_configured",
          message: "UPSTREAM_URL is missing or invalid.",
        },
      },
      origin,
      allowedOrigins,
    );
  }

  const requestBody = await request.arrayBuffer();

  try {
    const upstreamResponse = await fetch(upstreamUrl.toString(), {
      method: "POST",
      headers: cloneUpstreamHeaders(request, env.INTERNAL_TOKEN || ""),
      body: requestBody,
      redirect: "manual",
      signal: createTimeoutSignal(parseTimeoutMs(env.REQUEST_TIMEOUT_MS)),
    });

    return withCors(upstreamResponse, origin, allowedOrigins);
  } catch (error) {
    const code = error?.name === "TimeoutError" ? "upstream_timeout" : "upstream_unavailable";
    const status = error?.name === "TimeoutError" ? 504 : 502;

    return json(
      status,
      {
        error: {
          code,
          message: "The upstream runtime is unavailable.",
        },
      },
      origin,
      allowedOrigins,
    );
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get("origin")?.trim() || "";
    const allowedOrigins = parseAllowedOrigins(env.ALLOWED_ORIGINS);

    if (url.pathname !== API_PATH) {
      return new Response("Not Found", { status: 404 });
    }

    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: createCorsHeaders(origin, allowedOrigins),
      });
    }

    if (request.method !== "POST") {
      return json(
        405,
        {
          error: {
            code: "method_not_allowed",
            message: "Only POST is allowed.",
          },
        },
        origin,
        allowedOrigins,
      );
    }

    if (!isAllowedOrigin(origin, allowedOrigins)) {
      return json(
        403,
        {
          error: {
            code: "forbidden_origin",
            message: "Origin is not allowed.",
          },
        },
        origin,
        allowedOrigins,
      );
    }

    return handleDirectRuntime(request, env, origin, allowedOrigins);
  },
};
