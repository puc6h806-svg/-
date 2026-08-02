const form = document.querySelector('#search-form');
const input = document.querySelector('#question');
const thread = document.querySelector('#thread');
const tree = document.querySelector('#tree');
const nodeCount = document.querySelector('#node-count');
const clearTreeButton = document.querySelector('#clear-tree');
const undoTreeButton = document.querySelector('#undo-tree');
const redoTreeButton = document.querySelector('#redo-tree');
const answerModeButton = document.querySelector('#answer-mode-button');
const answerModeLabel = document.querySelector('#answer-mode-label');
const answerModeMenu = document.querySelector('#answer-mode-menu');

// Add future response styles here; the picker and request payload will update automatically.
const ANSWER_MODES = [
  {
    id: 'concept',
    label: '知识点讲解与剖析',
    description: '梳理概念、机制与内在联系'
  },
  {
    id: 'exam',
    label: '考试知识点解析与示例',
    description: '聚焦考点、解题思路与典型例题'
  }
];
let currentAnswerMode = ANSWER_MODES[0].id;

const MAX_HISTORY = 60;
let nodes = [];
let nextNodeId = 1;
let selectionPrompt = null;
let activeNodeId = null;
let sessionVersion = 0;
let scrollFrame = null;
let focusLockUntil = 0;
let focusTimer = null;
let undoStack = [];
let redoStack = [];
let pendingControllers = new Map();
let dragState = { nodeId: null, targetId: null, mode: null, justDraggedUntil: 0 };

input.addEventListener('input', () => {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
});

form.addEventListener('submit', event => {
  event.preventDefault();
  const question = input.value.trim();
  if (question) ask(question);
});

function getAnswerMode(modeId = currentAnswerMode) {
  return ANSWER_MODES.find(mode => mode.id === modeId) || ANSWER_MODES[0];
}

function renderAnswerModeMenu() {
  answerModeMenu.innerHTML = ANSWER_MODES.map(mode => `
    <button class="answer-mode-option" type="button" role="menuitemradio" aria-checked="${mode.id === currentAnswerMode}" data-answer-mode="${mode.id}">
      <span class="answer-mode-option-check">${mode.id === currentAnswerMode ? '✓' : ''}</span>
      <span><strong>${mode.label}</strong><small>${mode.description}</small></span>
    </button>`).join('');
  answerModeLabel.textContent = getAnswerMode().label;
  answerModeMenu.querySelectorAll('[data-answer-mode]').forEach(option => {
    option.addEventListener('click', () => {
      currentAnswerMode = option.dataset.answerMode;
      answerModeLabel.textContent = getAnswerMode().label;
      answerModeButton.setAttribute('aria-expanded', 'false');
      answerModeMenu.hidden = true;
      renderAnswerModeMenu();
    });
  });
}

answerModeButton.addEventListener('click', () => {
  const willOpen = answerModeMenu.hidden;
  answerModeMenu.hidden = !willOpen;
  answerModeButton.setAttribute('aria-expanded', String(willOpen));
});

document.addEventListener('click', event => {
  if (!event.target.closest('.answer-mode-picker')) {
    answerModeMenu.hidden = true;
    answerModeButton.setAttribute('aria-expanded', 'false');
  }
});

renderAnswerModeMenu();

function normalize(value) {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function escapeHtml(value) {
  return value.replace(/[&<>'"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[char]));
}

function compactAnswerSpacing(value) {
  return value.replace(/\r\n/g, '\n').replace(/\n{2,}/g, '\n');
}

function matrixToTex(matrixText) {
  const rows = matrixText
    .slice(2, -2)
    .split(/\]\s*,\s*\[/)
    .map(row => row.split(',').map(cell => cell.trim()));
  if (!rows.length || rows.some(row => !row.length || row.some(cell => !cell))) return null;
  const width = rows[0].length;
  if (rows.some(row => row.length !== width)) return null;
  return `\\begin{bmatrix}${rows.map(row => row.join(' & ')).join(' \\\\ ')}\\end{bmatrix}`;
}

function replaceMatrixLiterals(value, reserve) {
  let output = '';
  let cursor = 0;
  while (cursor < value.length) {
    const start = value.indexOf('[[', cursor);
    if (start < 0) {
      output += value.slice(cursor);
      break;
    }
    const end = value.indexOf(']]', start + 2);
    if (end < 0) {
      output += value.slice(cursor);
      break;
    }
    output += value.slice(cursor, start);
    const literal = value.slice(start, end + 2);
    const tex = matrixToTex(literal);
    output += tex ? reserve(tex) : literal;
    cursor = end + 2;
  }
  return output;
}

function emphasizeImportantLabels(value) {
  const labels = '核心结论|结论|定义|重点|关键点|关键规则|规则|注意|易错点|考试要点|考点|最终结果|答案';
  const pattern = new RegExp(`(^|[。！？；：：]|\\n)(\\s*)(${labels})(：|:)([^。！？\\n]{2,80})`, 'g');
  return value.replace(pattern, '$1$2**$3$4$5**');
}

function renderInlineMarkup(value) {
  const mathTokens = [];
  const reserveMath = source => {
    const token = `@@MATH_${mathTokens.length}@@`;
    mathTokens.push(`<span class="math-inline">${escapeHtml(source)}</span>`);
    return token;
  };
  let text = replaceMatrixLiterals(emphasizeImportantLabels(value), reserveMath);
  text = text.replace(/\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]|\\\(([\s\S]+?)\\\)|\$([^$\n]+)\$/g, (_, display, bracket, inline, dollar) => reserveMath(display || bracket || inline || dollar));
  const safeText = escapeHtml(text).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  return safeText.replace(/@@MATH_(\d+)@@/g, (_, index) => mathTokens[Number(index)]);
}

function renderAnswerMarkup(value) {
  const lines = compactAnswerSpacing(value).split('\n');
  let markup = '';
  let openList = null;
  let displayMathLines = null;
  const closeList = () => {
    if (openList) {
      markup += `</${openList}>`;
      openList = null;
    }
  };

  for (const rawLine of lines) {
    const line = rawLine.trim();

    if (displayMathLines) {
      if (line === '\\]') {
        closeList();
        markup += `<div class="math-display"><span class="math-inline">${escapeHtml(displayMathLines.join('\n').trim())}</span></div>`;
        displayMathLines = null;
      } else {
        displayMathLines.push(rawLine);
      }
      continue;
    }

    if (line === '\\[') {
      closeList();
      displayMathLines = [];
      continue;
    }

    if (!line) {
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      closeList();
      const level = heading[1].length;
      markup += `<h${level} class="answer-heading answer-heading-${level}">${renderInlineMarkup(heading[2])}</h${level}>`;
      continue;
    }
    const unordered = line.match(/^[-*]\s+(.+)$/);
    const ordered = line.match(/^\d+[.)]\s+(.+)$/);
    if (unordered || ordered) {
      const listType = unordered ? 'ul' : 'ol';
      if (openList !== listType) {
        closeList();
        markup += `<${listType}>`;
        openList = listType;
      }
      markup += `<li>${renderInlineMarkup((unordered || ordered)[1])}</li>`;
      continue;
    }
    closeList();
    markup += `<p>${renderInlineMarkup(line)}</p>`;
  }
  if (displayMathLines) {
    markup += `<div class="math-display"><span class="math-inline">${escapeHtml(displayMathLines.join('\n').trim())}</span></div>`;
  }
  closeList();
  return markup;
}

function typesetAnswer(container) {
  if (!window.katex) return;
  container.querySelectorAll('.math-inline').forEach(element => {
    if (element.dataset.typeset === 'true') return;
    const source = element.textContent;
    try {
      window.katex.render(source, element, {
        displayMode: Boolean(element.closest('.math-display')),
        throwOnError: false,
        strict: 'ignore'
      });
      element.dataset.typeset = 'true';
    } catch (_) {
      element.classList.add('math-fallback');
    }
  });
}

function cancelStreamingPreview(node) {
  if (node.streamPreviewTimer) {
    window.clearTimeout(node.streamPreviewTimer);
    node.streamPreviewTimer = null;
  }
}

function getStreamSafeLength(value) {
  let cursor = 0;
  let safeLength = 0;
  let displayDepth = 0;

  while (cursor < value.length) {
    const newline = value.indexOf('\n', cursor);
    if (newline < 0) break;
    const rawLine = value.slice(cursor, newline);
    const openingBlocks = (rawLine.match(/\\\[/g) || []).length;
    const closingBlocks = (rawLine.match(/\\\]/g) || []).length;
    displayDepth = Math.max(0, displayDepth + openingBlocks - closingBlocks);
    if (!displayDepth) safeLength = newline + 1;
    cursor = newline + 1;
  }

  return safeLength;
}

function ensureStreamingState(node, answerElement) {
  if (node.streamRenderState?.answerElement === answerElement) return node.streamRenderState;
  const tail = document.createElement('span');
  tail.className = 'streaming-tail';
  answerElement.replaceChildren(tail);
  answerElement.classList.add('streaming-incremental');
  node.streamRenderState = { answerElement, processedLength: 0, tail };
  return node.streamRenderState;
}

function flushStreamingPreview(node, answerElement) {
  const state = ensureStreamingState(node, answerElement);
  const safeLength = getStreamSafeLength(node.answer);

  if (safeLength > state.processedLength) {
    const completedChunk = node.answer.slice(state.processedLength, safeLength);
    const completedMarkup = renderAnswerMarkup(completedChunk);
    if (completedMarkup) {
      const fragment = document.createRange().createContextualFragment(completedMarkup);
      typesetAnswer(fragment);
      state.tail.before(fragment);
    }
    state.processedLength = safeLength;
  }

  state.tail.textContent = node.answer.slice(state.processedLength);
}

function scheduleStreamingPreview(node, answerElement) {
  if (node.streamPreviewTimer) return;
  node.streamPreviewTimer = window.setTimeout(() => {
    node.streamPreviewTimer = null;
    if (!getNode(node.id) || !node.isStreaming) return;
    flushStreamingPreview(node, answerElement);
  }, 90);
}

function renderCompletedAnswer(node, answerElement) {
  cancelStreamingPreview(node);
  node.streamRenderState = null;
  answerElement.classList.remove('streaming-incremental', 'streaming-raw');
  answerElement.innerHTML = renderAnswerMarkup(node.answer || '');
  typesetAnswer(answerElement);
}

function getNode(nodeId) {
  return nodes.find(node => node.id === Number(nodeId));
}

function getChildren(parentId) {
  return nodes
    .filter(node => node.parentId === parentId)
    .sort((a, b) => (a.order ?? a.id) - (b.order ?? b.id));
}

function getDepth(node) {
  let depth = 0;
  let parent = getNode(node.parentId);
  while (parent && depth < nodes.length) {
    depth += 1;
    parent = getNode(parent.parentId);
  }
  return depth;
}

function flattenTree(parentId = null, output = []) {
  for (const node of getChildren(parentId)) {
    output.push(node);
    flattenTree(node.id, output);
  }
  return output;
}

function getSubtreeIds(nodeId, output = new Set()) {
  output.add(nodeId);
  getChildren(nodeId).forEach(child => getSubtreeIds(child.id, output));
  return output;
}

function captureState() {
  return {
    nextNodeId,
    activeNodeId,
    nodes: nodes.map(node => ({
      id: node.id,
      question: node.question,
      parentId: node.parentId,
      order: node.order,
      answer: node.answer,
      answerMode: node.answerMode
    }))
  };
}

function pushHistory(label) {
  undoStack.push({ label, state: captureState() });
  if (undoStack.length > MAX_HISTORY) undoStack.shift();
  redoStack = [];
  updateControls();
}

function abortPendingRequests() {
  pendingControllers.forEach(controller => controller.abort());
  pendingControllers.clear();
}

function syncAnswerInHistory(node) {
  for (const entry of [...undoStack, ...redoStack]) {
    const savedNode = entry.state.nodes.find(item => item.id === node.id);
    if (savedNode) savedNode.answer = node.answer;
  }
}

function restoreState(snapshot) {
  const oldTreePositions = capturePositions('.node-box[data-node-id]');
  const oldCardPositions = capturePositions('.answer-card[data-node-id]');
  sessionVersion += 1;
  abortPendingRequests();
  hideSelectionPrompt();
  thread.innerHTML = '';
  nodes = snapshot.nodes.map(data => ({ ...data, card: null, isStreaming: false }));
  nextNodeId = snapshot.nextNodeId;
  activeNodeId = nodes.some(node => node.id === snapshot.activeNodeId) ? snapshot.activeNodeId : (flattenTree()[0]?.id || null);
  nodes.forEach(node => { node.card = createAnswerCard(node, false); });
  reorderCards();
  renderTree();
  animateLayout(oldTreePositions, '.node-box[data-node-id]');
  animateLayout(oldCardPositions, '.answer-card[data-node-id]');
  document.querySelectorAll('.answer-card, .node-box').forEach(element => flashClass(element, 'history-return'));
  updateControls();
}

function undo() {
  if (!undoStack.length || pendingControllers.size) return;
  const entry = undoStack.pop();
  redoStack.push({ label: entry.label, state: captureState() });
  restoreState(entry.state);
}

function redo() {
  if (!redoStack.length || pendingControllers.size) return;
  const entry = redoStack.pop();
  undoStack.push({ label: entry.label, state: captureState() });
  restoreState(entry.state);
}

function updateControls() {
  const hasContent = nodes.length > 0 || thread.children.length > 0;
  const isStreaming = pendingControllers.size > 0;
  clearTreeButton.disabled = !hasContent;
  undoTreeButton.disabled = !undoStack.length || isStreaming;
  redoTreeButton.disabled = !redoStack.length || isStreaming;
  undoTreeButton.title = isStreaming ? '回答生成完成后可撤销' : (undoStack.length ? `撤销：${undoStack.at(-1).label}（Ctrl+Z）` : '没有可撤销的操作');
  redoTreeButton.title = isStreaming ? '回答生成完成后可恢复' : (redoStack.length ? `恢复：${redoStack.at(-1).label}（Ctrl+Y）` : '没有可恢复的操作');
}

function createAnswerCard(node, animate = true) {
  const card = document.createElement('article');
  card.className = `answer-card${node.parentId ? ' child' : ''}${animate ? ' card-enter' : ''}`;
  card.dataset.nodeId = node.id;
  card.innerHTML = `
    <div class="card-meta">
      <span class="question-label">${node.parentId ? '延伸提问' : '主问题'}</span>
      <span class="card-index">节点 ${String(node.id).padStart(2, '0')}</span>
    </div>
    <h3 class="card-question">${escapeHtml(node.question)}</h3>
    <div class="answer-text${node.isStreaming ? ' streaming' : ''}"></div>
    ${node.isStreaming ? '<div class="loading">正在连接模型…</div>' : ''}
    <div class="card-actions">
      <button class="follow-up-button" type="button" ${node.isStreaming ? 'disabled' : ''}>追问</button>
    </div>
    <form class="follow-up-form" hidden>
      <label class="follow-up-label">继续追问</label>
      <textarea class="follow-up-input" rows="2" placeholder="输入针对这个回答的问题…"></textarea>
      <div class="follow-up-actions">
        <button class="follow-up-cancel" type="button">取消</button>
        <button class="follow-up-submit" type="submit">提交追问 ↗</button>
      </div>
    </form>`;
  const answerElement = card.querySelector('.answer-text');
  answerElement.innerHTML = renderAnswerMarkup(node.answer || '');
  typesetAnswer(answerElement);
  attachFollowUp(card, node);
  return card;
}

function attachFollowUp(card, node) {
  const trigger = card.querySelector('.follow-up-button');
  const form = card.querySelector('.follow-up-form');
  const followUpInput = card.querySelector('.follow-up-input');
  const close = () => {
    form.hidden = true;
    card.classList.remove('follow-up-open');
    followUpInput.value = '';
  };

  trigger.addEventListener('click', () => {
    if (trigger.disabled) return;
    document.querySelectorAll('.follow-up-form:not([hidden])').forEach(otherForm => {
      if (otherForm !== form) {
        otherForm.hidden = true;
        otherForm.closest('.answer-card')?.classList.remove('follow-up-open');
      }
    });
    form.hidden = false;
    card.classList.add('follow-up-open');
    setActiveNode(node.id);
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    followUpInput.focus();
  });

  card.querySelector('.follow-up-cancel').addEventListener('click', close);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const question = followUpInput.value.trim();
    if (!question || trigger.disabled) return;
    close();
    ask(question, node);
  });
}

function updateCardRelationship(node) {
  const depth = getDepth(node);
  node.card.classList.toggle('child', depth > 0);
  node.card.style.setProperty('--card-indent', `${Math.min(depth, 4) * 22}px`);
  node.card.querySelector('.question-label').textContent = depth > 0 ? '延伸提问' : '主问题';
}

function reorderCards() {
  flattenTree().forEach(node => {
    updateCardRelationship(node);
    thread.append(node.card);
  });
}

function setActiveNode(nodeId, scrollTree = true) {
  const node = getNode(nodeId);
  if (!node) return;
  const changed = activeNodeId !== node.id;
  activeNodeId = node.id;
  document.querySelectorAll('.answer-card').forEach(card => card.classList.toggle('selected', Number(card.dataset.nodeId) === node.id));
  document.querySelectorAll('.node-box').forEach(box => box.classList.toggle('active', Number(box.closest('.node')?.dataset.nodeId) === node.id));
  if (changed && scrollTree) {
    const treeBox = tree.querySelector(`[data-node-id="${node.id}"] > .node-box`);
    if (treeBox) {
      const targetTop = treeBox.offsetTop - tree.clientHeight / 2 + treeBox.offsetHeight / 2;
      tree.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
    }
  }
}

function focusNode(nodeId) {
  const node = getNode(nodeId);
  if (!node) return;
  focusLockUntil = performance.now() + 850;
  setActiveNode(node.id);
  node.card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  flashClass(node.card, 'focus-arrival');
  clearTimeout(focusTimer);
  focusTimer = window.setTimeout(scheduleBrowsingDetection, 900);
}

async function ask(question, parent = null, answerMode = currentAnswerMode) {
  hideSelectionPrompt();
  const cleanQuestion = question.trim();
  if (!cleanQuestion) return;

  const existing = nodes.find(node => normalize(node.question) === normalize(cleanQuestion));
  if (existing) {
    focusNode(existing.id);
    return;
  }

  pushHistory('新增问题');
  const parentId = parent?.id || null;
  const node = {
    id: nextNodeId++,
    question: cleanQuestion,
    parentId,
    order: getChildren(parentId).length,
    answer: '',
    answerMode: getAnswerMode(answerMode).id,
    card: null,
    isStreaming: true
  };
  node.card = createAnswerCard(node);
  nodes.push(node);
  reorderCards();
  renderTree(node.id);
  updateControls();
  focusNode(node.id);
  input.value = '';
  input.style.height = 'auto';

  const requestVersion = sessionVersion;
  const controller = new AbortController();
  pendingControllers.set(node.id, controller);
  updateControls();

  try {
    const response = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        question: cleanQuestion,
        parentQuestion: parent?.question,
        parentAnswer: parent?.answer,
        answerMode: node.answerMode
      })
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || '请求失败');
    }

    const answerElement = node.card.querySelector('.answer-text');
    const loadingElement = node.card.querySelector('.loading');
    let receivedText = false;
    await readAnswerStream(response, delta => {
      if (requestVersion !== sessionVersion || !getNode(node.id)) return;
      if (!receivedText) {
        receivedText = true;
        loadingElement.textContent = '正在生成…';
        answerElement.classList.add('streaming');
      }
      node.answer += delta;
      scheduleStreamingPreview(node, answerElement);
    });

    if (requestVersion !== sessionVersion || !getNode(node.id)) return;
    node.isStreaming = false;
    if (!node.answer) {
      node.answer = '暂时没有生成回答。';
    }
    renderCompletedAnswer(node, answerElement);
    answerElement.classList.remove('streaming');
    loadingElement?.remove();
    node.card.querySelector('.follow-up-button').disabled = false;
    flashClass(node.card, 'stream-finished');
  } catch (error) {
    if (requestVersion !== sessionVersion || error.name === 'AbortError' || !getNode(node.id)) return;
    node.isStreaming = false;
    cancelStreamingPreview(node);
    node.card.querySelector('.answer-text')?.classList.remove('streaming');
    node.card.querySelector('.follow-up-button').disabled = false;
    const loading = node.card.querySelector('.loading');
    if (loading) {
      loading.textContent = `无法获取回答：${error.message}`;
      loading.classList.add('error');
    }
  } finally {
    cancelStreamingPreview(node);
    syncAnswerInHistory(node);
    pendingControllers.delete(node.id);
    updateControls();
  }
}

async function readAnswerStream(response, onDelta) {
  if (!response.body) throw new Error('当前浏览器不支持流式输出');
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error);
    if (payload.answer) onDelta(payload.answer);
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';

  const consumeLine = line => {
    if (!line.trim()) return;
    const payload = JSON.parse(line);
    if (payload.error) throw new Error(payload.error);
    if (payload.delta) onDelta(payload.delta);
  };

  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    lines.forEach(consumeLine);
    if (done) break;
  }
  if (buffer.trim()) consumeLine(buffer);
}

function renderTree(newNodeId = null) {
  const previousScroll = tree.scrollTop;
  tree.innerHTML = '';
  if (!nodes.length) {
    tree.classList.add('empty');
    tree.innerHTML = '<div class="empty-tree"><span>◌</span><p>你的问题树<br>会从这里开始生长</p></div>';
  } else {
    tree.classList.remove('empty');
    getChildren(null).forEach(root => tree.append(buildTreeNode(root, newNodeId)));
  }
  nodeCount.textContent = `${nodes.length} 个节点`;
  tree.scrollTop = previousScroll;
  updateControls();
  if (activeNodeId) setActiveNode(activeNodeId, false);
}

function buildTreeNode(node, newNodeId) {
  const item = document.createElement('div');
  item.className = `node ${node.parentId ? 'branch' : 'root'}${node.id === newNodeId ? ' node-new' : ''}`;
  item.dataset.nodeId = node.id;

  const box = document.createElement('button');
  box.className = 'node-box';
  box.type = 'button';
  box.draggable = true;
  box.dataset.nodeId = node.id;
  box.innerHTML = `<span class="node-order">${String(node.id).padStart(2, '0')}</span><span class="node-question">${escapeHtml(node.question)}</span><span class="node-state">正在浏览</span><span class="drag-grip" aria-hidden="true">⋮⋮</span>`;
  box.addEventListener('click', () => {
    if (Date.now() >= dragState.justDraggedUntil) focusNode(node.id);
  });
  box.addEventListener('dragstart', event => startDrag(event, node.id));
  box.addEventListener('dragend', endDrag);
  item.append(box);

  const childDrop = document.createElement('div');
  childDrop.className = 'node-drop-zone node-drop-child';
  childDrop.textContent = '成为子节点';
  bindDropZone(childDrop, node.id, 'child');
  item.append(childDrop);

  const siblingDrop = document.createElement('div');
  siblingDrop.className = 'node-drop-zone node-drop-after';
  siblingDrop.textContent = '并列放置';
  bindDropZone(siblingDrop, node.id, 'sibling');
  item.append(siblingDrop);

  const children = getChildren(node.id);
  if (children.length) {
    const childList = document.createElement('div');
    childList.className = 'node-children';
    children.forEach(child => childList.append(buildTreeNode(child, newNodeId)));
    item.append(childList);
  }
  return item;
}

function startDrag(event, nodeId) {
  dragState.nodeId = nodeId;
  dragState.targetId = null;
  dragState.mode = null;
  event.dataTransfer.effectAllowed = 'move';
  event.dataTransfer.setData('text/plain', String(nodeId));
  const subtree = getSubtreeIds(nodeId);
  tree.classList.add('drag-session');
  tree.querySelectorAll('.node').forEach(item => {
    const itemId = Number(item.dataset.nodeId);
    item.classList.toggle('drag-source', itemId === nodeId);
    item.classList.toggle('invalid-drop', subtree.has(itemId));
  });
}

function endDrag() {
  dragState.justDraggedUntil = Date.now() + 300;
  dragState.nodeId = null;
  clearDropTargets();
  tree.classList.remove('drag-session');
  tree.querySelectorAll('.drag-source, .invalid-drop').forEach(item => item.classList.remove('drag-source', 'invalid-drop'));
}

function bindDropZone(zone, targetId, mode) {
  const isValid = () => dragState.nodeId && !getSubtreeIds(dragState.nodeId).has(targetId);
  zone.addEventListener('dragenter', event => {
    if (!isValid()) return;
    event.preventDefault();
    markDropTarget(zone, targetId, mode);
  });
  zone.addEventListener('dragover', event => {
    if (!isValid()) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    markDropTarget(zone, targetId, mode);
  });
  zone.addEventListener('drop', event => {
    if (!isValid()) return;
    event.preventDefault();
    const draggedId = dragState.nodeId;
    dragState.justDraggedUntil = Date.now() + 300;
    moveNode(draggedId, targetId, mode);
    endDrag();
  });
}

function markDropTarget(zone, targetId, mode) {
  if (dragState.targetId === targetId && dragState.mode === mode) return;
  clearDropTargets();
  dragState.targetId = targetId;
  dragState.mode = mode;
  zone.classList.add('drop-ready');
}

function clearDropTargets() {
  tree.querySelectorAll('.drop-ready').forEach(zone => zone.classList.remove('drop-ready'));
  dragState.targetId = null;
  dragState.mode = null;
}

function moveNode(draggedId, targetId, mode) {
  const dragged = getNode(draggedId);
  const target = getNode(targetId);
  if (!dragged || !target || dragged.id === target.id || getSubtreeIds(dragged.id).has(target.id)) return;

  const oldParentId = dragged.parentId;
  if (mode === 'child') {
    const targetChildren = getChildren(target.id);
    if (dragged.parentId === target.id && targetChildren.at(-1)?.id === dragged.id) return;
  } else {
    const siblings = getChildren(target.parentId);
    if (dragged.parentId === target.parentId && siblings[siblings.indexOf(target) + 1]?.id === dragged.id) return;
  }

  const movedIds = getSubtreeIds(dragged.id);
  const oldTreePositions = capturePositions('.node-box[data-node-id]');
  const oldCardPositions = capturePositions('.answer-card[data-node-id]');
  pushHistory('移动节点');

  const oldSiblings = getChildren(oldParentId).filter(node => node.id !== dragged.id);
  oldSiblings.forEach((node, index) => { node.order = index; });

  if (mode === 'child') {
    dragged.parentId = target.id;
    dragged.order = getChildren(target.id).filter(node => node.id !== dragged.id).length;
  } else {
    const newParentId = target.parentId;
    const newSiblings = getChildren(newParentId).filter(node => node.id !== dragged.id);
    const targetIndex = newSiblings.findIndex(node => node.id === target.id);
    dragged.parentId = newParentId;
    newSiblings.splice(targetIndex + 1, 0, dragged);
    newSiblings.forEach((node, index) => { node.order = index; });
  }

  reorderCards();
  renderTree();
  animateLayout(oldTreePositions, '.node-box[data-node-id]');
  animateLayout(oldCardPositions, '.answer-card[data-node-id]');
  movedIds.forEach(id => {
    const treeNode = tree.querySelector(`[data-node-id="${id}"] > .node-box`);
    const card = getNode(id)?.card;
    if (treeNode) flashClass(treeNode, 'node-moved');
    if (card) flashClass(card, 'card-moved');
  });
  setActiveNode(dragged.id);
}

function capturePositions(selector) {
  return new Map([...document.querySelectorAll(selector)].map(element => [Number(element.dataset.nodeId), element.getBoundingClientRect()]));
}

function animateLayout(previousPositions, selector) {
  document.querySelectorAll(selector).forEach(element => {
    const previous = previousPositions.get(Number(element.dataset.nodeId));
    if (!previous) return;
    const current = element.getBoundingClientRect();
    const deltaX = previous.left - current.left;
    const deltaY = previous.top - current.top;
    if (Math.abs(deltaX) < 1 && Math.abs(deltaY) < 1) return;
    element.animate(
      [
        { transform: `translate(${deltaX}px, ${deltaY}px)`, opacity: 0.72 },
        { transform: 'translate(0, 0)', opacity: 1 }
      ],
      { duration: 440, easing: 'cubic-bezier(.2,.8,.2,1)' }
    );
  });
}

function flashClass(element, className) {
  element.classList.remove(className);
  void element.offsetWidth;
  element.classList.add(className);
  window.setTimeout(() => element.classList.remove(className), 850);
}

function clearAll() {
  if (!nodes.length && !thread.children.length) return;
  if (!window.confirm('确认清除全部问题、回答和节点吗？可以使用“撤销”恢复。')) return;
  pushHistory('清除全部节点');
  sessionVersion += 1;
  abortPendingRequests();
  nodes = [];
  nextNodeId = 1;
  activeNodeId = null;
  hideSelectionPrompt();
  thread.innerHTML = '';
  renderTree();
}

clearTreeButton.addEventListener('click', clearAll);
undoTreeButton.addEventListener('click', undo);
redoTreeButton.addEventListener('click', redo);

document.addEventListener('keydown', event => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
  const editing = event.target.matches('textarea, input, [contenteditable="true"]');
  if (editing) return;
  if (event.key.toLowerCase() === 'z') {
    event.preventDefault();
    event.shiftKey ? redo() : undo();
  } else if (event.key.toLowerCase() === 'y') {
    event.preventDefault();
    redo();
  }
});

function detectBrowsingNode() {
  scrollFrame = null;
  if (!nodes.length || performance.now() < focusLockUntil) return;
  const viewportTop = 86;
  const viewportBottom = window.innerHeight;
  const viewportCenter = viewportTop + (viewportBottom - viewportTop) / 2;
  let closest = null;
  for (const node of nodes) {
    const rect = node.card.getBoundingClientRect();
    if (rect.bottom <= viewportTop || rect.top >= viewportBottom) continue;
    const distance = rect.top <= viewportCenter && rect.bottom >= viewportCenter
      ? 0
      : Math.min(Math.abs(rect.top - viewportCenter), Math.abs(rect.bottom - viewportCenter));
    if (!closest || distance < closest.distance) closest = { node, distance };
  }
  if (closest) setActiveNode(closest.node.id);
}

function scheduleBrowsingDetection() {
  if (scrollFrame) return;
  scrollFrame = window.requestAnimationFrame(detectBrowsingNode);
}

window.addEventListener('scroll', scheduleBrowsingDetection, { passive: true });
window.addEventListener('resize', scheduleBrowsingDetection);

function hideSelectionPrompt() {
  selectionPrompt?.remove();
  selectionPrompt = null;
}

function showSelectionPrompt(text, rect, parentId) {
  hideSelectionPrompt();
  selectionPrompt = document.createElement('button');
  selectionPrompt.type = 'button';
  selectionPrompt.className = 'selection-prompt';
  selectionPrompt.textContent = '提问选项';
  selectionPrompt.title = `围绕“${text}”提问`;
  selectionPrompt.addEventListener('mousedown', event => event.preventDefault());
  selectionPrompt.addEventListener('click', () => {
    const selectedText = selectionPrompt.dataset.text;
    const parent = getNode(selectionPrompt.dataset.parentId) || null;
    hideSelectionPrompt();
    window.getSelection()?.removeAllRanges();
    ask(selectedText, parent);
  });
  selectionPrompt.dataset.text = text;
  selectionPrompt.dataset.parentId = String(parentId);
  document.body.append(selectionPrompt);
  const left = Math.min(Math.max(rect.left + window.scrollX, 8), window.scrollX + window.innerWidth - 100);
  selectionPrompt.style.left = `${left}px`;
  selectionPrompt.style.top = `${rect.bottom + window.scrollY + 8}px`;
}

function handleTextSelection() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return hideSelectionPrompt();
  const text = selection.toString().trim();
  const range = selection.getRangeAt(0);
  const commonNode = range.commonAncestorContainer;
  const commonElement = commonNode.nodeType === Node.ELEMENT_NODE ? commonNode : commonNode.parentElement;
  const card = commonElement?.closest('.answer-card');
  if (!text || !card || text.length > 80) return hideSelectionPrompt();
  showSelectionPrompt(text, range.getBoundingClientRect(), Number(card.dataset.nodeId));
}

document.addEventListener('selectionchange', handleTextSelection);
document.addEventListener('mouseup', () => window.setTimeout(handleTextSelection, 0));
document.addEventListener('mousedown', event => {
  if (selectionPrompt && !selectionPrompt.contains(event.target)) hideSelectionPrompt();
});

updateControls();
