const http = require('http');
const fs = require('fs');
const path = require('path');
const https = require('https');

const root = path.join(__dirname, 'public');
const port = Number(process.env.PORT || 3000);
const deepSeekConfigPath = path.join(__dirname, 'config', 'deepseek.json');
const defaultDeepSeekConfig = {
  apiKey: '',
  baseUrl: 'https://api.deepseek.com',
  model: 'deepseek-v4-flash',
  temperature: 0.4,
  stream: true
};

function loadDeepSeekConfig() {
  if (!fs.existsSync(deepSeekConfigPath)) return defaultDeepSeekConfig;
  try {
    const fileConfig = JSON.parse(fs.readFileSync(deepSeekConfigPath, 'utf8'));
    return { ...defaultDeepSeekConfig, ...fileConfig };
  } catch (error) {
    console.warn(`Unable to read ${deepSeekConfigPath}: ${error.message}`);
    return defaultDeepSeekConfig;
  }
}

const deepSeekConfig = loadDeepSeekConfig();
const apiKey = String(deepSeekConfig.apiKey || process.env.DEEPSEEK_API_KEY || '').trim();
const apiBaseUrl = new URL(deepSeekConfig.baseUrl || process.env.DEEPSEEK_API_URL || defaultDeepSeekConfig.baseUrl);

// Add future response styles here and use the same id in the homepage picker.
const ANSWER_MODES = {
  concept: {
    label: '知识点讲解与剖析',
    instruction: '重点梳理定义、核心概念、运行机制、因果关系和知识点之间的联系。'
  },
  exam: {
    label: '考试知识点解析与示例',
    instruction: '重点提炼考试要点、常见考法、解题思路、易错点，并给出具有代表性的示例。'
  }
};

function getAnswerMode(modeId) {
  return ANSWER_MODES[modeId] || ANSWER_MODES.concept;
}

function json(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function demoAnswer(question, parent, answerMode) {
  const mode = getAnswerMode(answerMode);
  if (parent) return {
    answer: `## 结论\n**核心结论：**「${question}」是理解这个主题时很关键的一层。\n\n### 分析路径\n当前回答方式为“${mode.label}”。先明确概念边界，再看它如何影响实际结果。你可以自由选中回答中的任意文字，继续沿着这条线索向下探索。`
  };
  return {
    answer: `# ${question}\n\n## 核心结论\n**结论：**这是一个适合分层探索的问题。当前回答方式为“${mode.label}”。\n\n### 关键理解\n${question} 的核心在于把背景、关键机制和实际影响串起来。选中回答中的任意文字即可继续提问，新的回答会保留在当前回答下方。`
  };
}

function startStream(res) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no'
  });
}

function writeStream(res, payload) {
  if (!res.destroyed && !res.writableEnded) res.write(`${JSON.stringify(payload)}\n`);
}

function writeProviderPayload(payload, res) {
  const delta = payload.choices?.[0]?.delta?.content;
  const answer = payload.choices?.[0]?.message?.content;
  if (delta) writeStream(res, { delta });
  else if (answer) writeStream(res, { delta: answer });
}

function consumeProviderEvent(event, res) {
  const data = event
    .split(/\r?\n/)
    .filter(line => line.startsWith('data:'))
    .map(line => line.slice(5).trim())
    .join('\n')
    .trim();
  if (!data || data === '[DONE]') return;
  try {
    writeProviderPayload(JSON.parse(data), res);
  } catch (_) {
    // Keep incomplete provider events in the buffer until the next boundary.
  }
}

function streamDemo(question, parent, answerMode, res) {
  const answer = demoAnswer(question, parent, answerMode).answer;
  const characters = Array.from(answer);
  let index = 0;
  startStream(res);
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) return clearInterval(timer);
    const size = /[，。；：！？\n]/.test(characters[index] || '') ? 1 : 2;
    const delta = characters.slice(index, index + size).join('');
    index += size;
    if (delta) writeStream(res, { delta });
    if (index >= characters.length) {
      clearInterval(timer);
      writeStream(res, { done: true });
      res.end();
    }
  }, 28);
}

function streamDeepSeek(messages, res) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      model: deepSeekConfig.model,
      temperature: deepSeekConfig.temperature,
      stream: deepSeekConfig.stream,
      messages
    });
    const request = https.request({
      hostname: apiBaseUrl.hostname,
      port: apiBaseUrl.port || 443,
      path: `${apiBaseUrl.pathname.replace(/\/$/, '')}/chat/completions`,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    }, response => {
      if (response.statusCode >= 400) {
        let errorBody = '';
        response.on('data', chunk => { errorBody += chunk; });
        response.on('end', () => {
          try {
            const parsed = JSON.parse(errorBody);
            reject(new Error(parsed.error?.message || 'DeepSeek 请求失败'));
          } catch (_) {
            reject(new Error(`DeepSeek 请求失败（${response.statusCode}）`));
          }
        });
        return;
      }

      startStream(res);
      let buffer = '';
      response.on('data', chunk => {
        buffer += chunk.toString('utf8');
        const events = buffer.split(/\r?\n\r?\n/);
        buffer = events.pop() || '';
        events.forEach(event => consumeProviderEvent(event, res));
      });
      response.on('end', () => {
        if (buffer.trim()) {
          if (buffer.includes('data:')) {
            consumeProviderEvent(buffer, res);
          } else {
            try {
              writeProviderPayload(JSON.parse(buffer), res);
            } catch (_) {
              // The provider may end with a non-JSON keep-alive fragment.
            }
          }
        }
        writeStream(res, { done: true });
        if (!res.writableEnded) res.end();
        resolve();
      });
      response.on('error', error => {
        if (res.headersSent) {
          writeStream(res, { error: error.message || '流式连接中断' });
          if (!res.writableEnded) res.end();
          resolve();
        } else {
          reject(error);
        }
      });
    });
    request.on('error', reject);
    request.write(payload);
    request.end();
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; if (body.length > 1000000) req.destroy(); });
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'POST' && req.url === '/api/chat') {
    try {
      const { question, parentQuestion, parentAnswer, answerMode } = await readBody(req);
      if (!question) return json(res, 400, { error: '请输入问题' });
      const mode = getAnswerMode(answerMode);
      if (!apiKey) return streamDemo(question, parentQuestion, answerMode, res);
      const system = `你是一个严谨、条理清晰、详尽的中文研究助手。回答方式为“${mode.label}”。${mode.instruction}
回答要求：
1. 先给出明确结论，再分层解释原因、关键知识点、边界条件和示例；内容要详尽但避免重复。
2. 不仅标题要有层级，正文中的重点结论、定义、关键数字、规则、考试考点、易错点、最终结果和注意事项也必须使用 **加粗**；不要只加粗标题。
3. 可以使用 Markdown 风格的一级、二级、三级标题（#、##、###）、项目符号列表和 **加粗** 来组织内容。
4. 如果涉及公式、矩阵、方程或计算，可以使用 KaTeX 可识别的数学表达式；矩阵也可以使用形如 [[1, 2], [3, 4]] 的文本表示，系统会自动排版。不要只给推导过程，必须同时明确写出最终结果、数值和单位（如适用）。
5. 不要额外推荐后续问题，也不要标注可提问词语。`;
      const context = parentQuestion
        ? `这是对上层问题“${parentQuestion}”及其回答“${parentAnswer || ''}”的子问题，请明确承接关系。`
        : '这是根问题，请先给出清晰的结论，再补充关键背景。';
      await streamDeepSeek([{ role: 'system', content: system }, { role: 'user', content: `${context}\n问题：${question}` }], res);
    } catch (error) {
      if (res.headersSent) {
        writeStream(res, { error: error.message || '服务暂时不可用' });
        if (!res.writableEnded) res.end();
      } else {
        json(res, 500, { error: error.message || '服务暂时不可用' });
      }
    }
    return;
  }
  const requestedPath = (req.url || '/').split('?')[0];
  const relativePath = requestedPath === '/' ? 'index.html' : requestedPath.replace(/^[/\\]+/, '');
  const file = path.resolve(root, relativePath);
  const rootPrefix = `${root}${path.sep}`;
  if (file !== root && !file.startsWith(rootPrefix)) return json(res, 403, { error: 'Forbidden' });
  fs.readFile(file, (error, data) => {
    if (error) return json(res, 404, { error: 'Not found' });
    const type = file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html';
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8` });
    res.end(data);
  });
});

server.listen(port, () => console.log(`Threaded Searcher running at http://localhost:${port}`));
