// ==UserScript==
// @name         teleagent 定时发送检查消息
// @namespace    local.teleagent.heartbeat
// @version      1.4.0
// @description  agent 停止后延迟一段时间（默认5分钟）自动向 teleagent 发送一句话（发送前问 foreman 要 hotfix/sit 目标）；检测到「任务已暂停」横幅立即自动发送「继续」恢复
// @match        https://agent.teleai.com.cn/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_xmlhttpRequest
// @connect      127.0.0.1
// @connect      localhost
// ==/UserScript==

(function () {
  'use strict';

  const DEFAULT_MESSAGE = '检查 win-ai-harness http://127.0.0.1:8080/health 是否返回 200';

  // 以下选择器基于 2026-11 实测：输入框是 Slate 编辑器，发送按钮 aria-label=运行，
  // agent 执行期间按钮变为 暂停
  const AREA_SEL = '[data-testid="prompt-input-area"]';
  const EDITOR_SEL = AREA_SEL + ' [contenteditable="true"]';
  const RUN_SEL = AREA_SEL + ' button[aria-label="运行"]';
  const BUSY_SEL = AREA_SEL + ' button[aria-label="暂停"]';

  const cfg = {
    // agent 停止后等待的分钟数，到点才发送
    delayMin: GM_getValue('delayMin', 5),
    // foreman 地址：发送前拉 /api/teleagent/target 决定本次消息内容
    foremanUrl: GM_getValue('foremanUrl', 'http://127.0.0.1:7317'),
    // 目标消息模板：foreman 返回 hotfix/sit 时替换 {target}
    messageTemplate: GM_getValue('messageTemplate', '跑{target}'),
    // 兜底消息：foreman 不可达或没有目标记录时才发它
    message: GM_getValue('message', DEFAULT_MESSAGE),
    enabled: GM_getValue('enabled', true),
  };

  // 触发模型：mode=watch 时监视忙闲，观察到「运行中 → 停止」转变后进入 delay 倒计时；
  // 倒计时期间 agent 又开始运行则取消，回到 watch 等下一次停止。
  let mode = 'watch'; // 'watch' | 'delay'
  let sawBusy = false; // watch 阶段是否观察到过 agent 运行中
  let remainingSec = 0;
  let sending = false;
  let panelCollapsed = false;

  function saveCfg() {
    GM_setValue('delayMin', cfg.delayMin);
    GM_setValue('foremanUrl', cfg.foremanUrl);
    GM_setValue('messageTemplate', cfg.messageTemplate);
    GM_setValue('message', cfg.message);
    GM_setValue('enabled', cfg.enabled);
  }

  function delaySeconds() {
    return Math.max(30, Math.round(cfg.delayMin * 60));
  }

  // ---------- 问 foreman 要本次消息 ----------

  // GET {foremanUrl}/api/teleagent/target：命中 hotfix/sit 就按模板生成消息，
  // 超时/不可达/无记录一律回落兜底消息（返回 null 表示用兜底）。
  function fetchTarget() {
    return new Promise((resolve) => {
      let settled = false;
      const done = (v) => {
        if (!settled) {
          settled = true;
          resolve(v);
        }
      };
      try {
        GM_xmlhttpRequest({
          method: 'GET',
          url: cfg.foremanUrl.replace(/\/+$/, '') + '/api/teleagent/target',
          timeout: 3000,
          onload: (resp) => {
            try {
              const data = JSON.parse(resp.responseText);
              const target = String(data?.target ?? '').trim().toLowerCase();
              if (data?.ok && (target === 'hotfix' || target === 'sit')) {
                done(target);
              } else {
                log('foreman 无目标记录，用兜底消息');
                done(null);
              }
            } catch (e) {
              log('foreman 响应解析失败，用兜底消息');
              done(null);
            }
          },
          onerror: () => {
            log('foreman 不可达，用兜底消息');
            done(null);
          },
          ontimeout: () => {
            log('foreman 超时，用兜底消息');
            done(null);
          },
        });
      } catch (e) {
        done(null);
      }
      // GM_xmlhttpRequest 有 timeout 但再兜一道，避免悬挂
      setTimeout(() => done(null), 5000);
    });
  }

  async function resolveMessage() {
    const target = await fetchTarget();
    if (!target) return cfg.message;
    const msg = String(cfg.messageTemplate || '').replace(/\{target\}/g, target).trim();
    if (!msg) return '跑' + target;
    log('foreman 目标：' + target);
    return msg;
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width < 10 || rect.height < 10) return false;
    const style = el.ownerDocument.defaultView.getComputedStyle(el);
    return style.visibility !== 'hidden' && style.display !== 'none';
  }

  function isInsideOwnPanel(el) {
    return !!el.closest('[data-teleagent-hb-panel]');
  }

  // ---------- 查找输入框与发送按钮 ----------

  function findInput() {
    const precise = document.querySelector(EDITOR_SEL);
    if (precise && isVisible(precise)) return precise;
    // 兜底：页面结构变化时退回通用查找（textarea / contenteditable / 文本输入框）
    let best = null;
    for (const el of document.querySelectorAll(
      'textarea, [contenteditable="true"], input[type="text"]',
    )) {
      if (el.disabled || el.readOnly || isInsideOwnPanel(el) || !isVisible(el)) continue;
      const score = el.tagName === 'TEXTAREA' ? 3 : el.isContentEditable ? 2 : 1;
      const rect = el.getBoundingClientRect();
      const key = score * 1e7 + rect.bottom;
      if (!best || key > best._hbKey) {
        best = el;
        best._hbKey = key;
      }
    }
    return best;
  }

  function findRunButton() {
    const precise = document.querySelector(RUN_SEL);
    if (precise) return precise;
    // 兜底：通用按钮文本匹配
    let best = null;
    let bestBottom = -1;
    for (const el of document.querySelectorAll('button, [role="button"]')) {
      if (el.disabled || !isVisible(el)) continue;
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        el.textContent ||
        ''
      ).trim();
      if (/验证码|取消|停止|暂停|清空|上传|附件/.test(label)) continue;
      // 暂停态下发送按钮可能标为 继续
      if (!/^(发送|发送消息|运行|继续|send|run|submit|resume)$/i.test(label)) continue;
      const bottom = el.getBoundingClientRect().bottom;
      if (bottom > bestBottom) {
        best = el;
        bestBottom = bottom;
      }
    }
    return best;
  }

  function isAgentBusy() {
    // agent 回复生成中：运行按钮被替换为 暂停
    return !!document.querySelector(BUSY_SEL);
  }

  // ---------- 写入消息 ----------

  function setInputText(editor, text) {
    editor.focus();
    // Slate 编辑器只响应 beforeinput；原生 setter 用于普通 textarea/input 兜底
    editor.dispatchEvent(
      new InputEvent('beforeinput', {
        bubbles: true,
        cancelable: true,
        inputType: 'insertText',
        data: text,
      }),
    );
  }

  function setNativeValue(el, text) {
    const proto =
      el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function pressEnter(el) {
    for (const type of ['keydown', 'keypress', 'keyup']) {
      el.dispatchEvent(
        new KeyboardEvent(type, {
          key: 'Enter',
          code: 'Enter',
          keyCode: 13,
          which: 13,
          bubbles: true,
          cancelable: true,
        }),
      );
    }
  }

  function getInputText(el) {
    return el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' ? el.value : el.textContent;
  }

  // ---------- 发送流程 ----------

  async function sendMessage() {
    if (sending) return;
    sending = true;
    let ok = false;
    let retrySoon = false; // 发送没成功时 30 秒后再试
    try {
      if (isAgentBusy()) {
        log('agent 正在执行，等它停止后再发送');
        mode = 'watch';
        sawBusy = true; // 它正在跑，停止转变自然由监视器接手
        return;
      }
      const input0 = findInput();
      if (!input0) {
        log('未找到聊天输入框，30秒后重试');
        retrySoon = true;
        return;
      }
      // 发送前问 foreman 本次跑 hotfix 还是 sit（问不到用兜底消息）；问完重找输入框防 SPA 重渲染
      const msg = (await resolveMessage()).trim();
      const input = findInput() || input0;
      const existing = getInputText(input).trim();
      if (existing && existing !== msg) {
        log('输入框中有内容，跳过本次发送');
        retrySoon = true;
        return;
      }

      if (!existing) {
        if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
          setNativeValue(input, msg);
        } else {
          setInputText(input, msg);
        }
        await sleep(600);
        if (!getInputText(input).trim()) {
          log('消息写入失败，30秒后重试');
          retrySoon = true;
          return;
        }
      }

      let btn = findRunButton();
      if (btn && btn.disabled) {
        pressEnter(input);
        await sleep(1500);
        btn = findRunButton();
      }
      if (!btn || btn.disabled) {
        log('发送按钮不可用，30秒后重试');
        retrySoon = true;
        return;
      }
      btn.click();
      await sleep(2000);

      const cleared = !getInputText(findInput() || input).trim();
      if (cleared || isAgentBusy()) {
        ok = true;
        log('已发送：' + msg);
      } else {
        log('发送未生效，30秒后重试');
        retrySoon = true;
      }
    } finally {
      sending = false;
      if (ok) {
        // 发送成功：agent 应即将开跑，回到监视状态等下一次「停止」
        mode = 'watch';
        sawBusy = false;
        remainingSec = 0;
      } else if (retrySoon) {
        mode = 'delay';
        remainingSec = 30;
      }
      // 其余情况（发送时发现 agent 正在执行）已在上面把状态交给监视器
      updatePanel();
    }
  }

  // ---------- 忙闲监视与倒计时 ----------

  let pausedLive = false; // 实时暂停态缓存，供面板显示

  setInterval(() => {
    if (!cfg.enabled || sending) {
      updatePanel();
      return;
    }
    pausedLive = isLivePaused();
    if (pausedLive) {
      // 任务已暂停：由「自动继续」接管，心跳倒计时冻结，避免心跳消息顶掉恢复
      updatePanel();
      return;
    }
    const busy = isAgentBusy();
    if (mode === 'watch') {
      if (busy) {
        sawBusy = true;
      } else if (sawBusy) {
        // 运行中 → 停止：启动「停止后延迟」倒计时
        mode = 'delay';
        sawBusy = false;
        remainingSec = delaySeconds();
        log(`agent 已停止，${cfg.delayMin} 分钟后发送`);
      }
    } else if (mode === 'delay') {
      if (busy) {
        // 延迟期间 agent 又开始运行，取消本次倒计时
        mode = 'watch';
        sawBusy = true;
        remainingSec = 0;
        log('agent 又开始运行，取消本次倒计时');
      } else {
        remainingSec -= 1;
        if (remainingSec <= 0) sendMessage();
      }
    }
    updatePanel();
  }, 1000);

  // ---------- 暂停自动继续（v1.4.0）----------

  // 暂停横幅形如「任务已暂停，可发送“继续”恢复执行」。
  // 「实时暂停」判定：横幅存在 + agent 非运行中 + 横幅之后没有新消息时间戳
  // （历史里的旧横幅后面必然跟着用户回复和时间戳，不会误判）。
  function isLivePaused() {
    if (isAgentBusy()) return false;
    const t = String(document.body.innerText || '');
    const i = t.lastIndexOf('任务已暂停');
    if (i < 0) return false;
    if (t.slice(i, i + 24).indexOf('恢复执行') < 0) return false;
    return !/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(t.slice(i + 24));
  }

  // 检测到暂停立即发一次「继续」；失败 30 秒重试，成功后横幅消失自然停手
  let resuming = false;
  let resumeBlockedUntil = 0;

  async function sendResume() {
    if (resuming || sending) return;
    resuming = true;
    let ok = false;
    try {
      if (!isLivePaused()) return; // 横幅已消失（人工处理过或已恢复）
      const input0 = findInput();
      if (!input0) {
        log('未找到输入框，30秒后重试「继续」');
        resumeBlockedUntil = Date.now() + 30000;
        return;
      }
      const msg = '继续';
      const input = findInput() || input0;
      const existing = getInputText(input).trim();
      if (existing && existing !== msg) {
        // 用户正在输入，不抢输入框
        log('输入框中有内容，跳过自动「继续」');
        resumeBlockedUntil = Date.now() + 30000;
        return;
      }
      if (!existing) {
        if (input.tagName === 'TEXTAREA' || input.tagName === 'INPUT') {
          setNativeValue(input, msg);
        } else {
          setInputText(input, msg);
        }
        await sleep(600);
        if (!getInputText(input).trim()) {
          log('「继续」写入失败，30秒后重试');
          resumeBlockedUntil = Date.now() + 30000;
          return;
        }
      }
      let btn = findRunButton();
      if (btn && btn.disabled) {
        pressEnter(input);
        await sleep(1500);
        btn = findRunButton();
      }
      if (!btn || btn.disabled) {
        log('发送按钮不可用，30秒后重试「继续」');
        resumeBlockedUntil = Date.now() + 30000;
        return;
      }
      btn.click();
      await sleep(2000);
      const cleared = !getInputText(findInput() || input).trim();
      if (cleared || isAgentBusy() || !isLivePaused()) {
        ok = true;
        log('检测到任务已暂停，已自动发送「继续」');
      } else {
        log('「继续」发送未生效，30秒后重试');
        resumeBlockedUntil = Date.now() + 30000;
      }
    } finally {
      resuming = false;
      if (ok) {
        pausedLive = false;
        resumeBlockedUntil = Date.now() + 15000; // 成功后短暂冷却防重复
      }
      updatePanel();
    }
  }

  setInterval(() => {
    if (!cfg.enabled || sending || resuming) return;
    if (Date.now() < resumeBlockedUntil) return;
    if (isLivePaused()) sendResume();
  }, 2000);

  // ---------- 悬浮面板 ----------

  const panel = document.createElement('div');
  panel.dataset.teleagentHbPanel = '1';
  panel.dataset.teleagentHbVersion = GM_info.script.version; // 供外部验证安装版本
  panel.style.cssText = [
    'position:fixed',
    'right:16px',
    'bottom:16px',
    'z-index:2147483647',
    'width:280px',
    'background:rgba(20,20,28,0.92)',
    'color:#e8e8ee',
    'border-radius:10px',
    'font:12px/1.5 system-ui,sans-serif',
    'box-shadow:0 4px 16px rgba(0,0,0,0.35)',
    'padding:10px 12px',
    'user-select:none',
  ].join(';');

  panel.innerHTML = `
    <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
      <b style="flex:1">定时发送</b>
      <span data-f="status" style="opacity:0.85"></span>
      <button data-f="toggle" style="all:unset;cursor:pointer;padding:0 4px">—</button>
    </div>
    <div data-f="body">
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
        <span>停止后延迟(分)</span>
        <input data-f="interval" type="number" min="0.5" step="0.5"
          style="all:unset;width:56px;background:#33333f;border-radius:4px;padding:2px 6px;text-align:center">
      </div>
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
        <span>foreman</span>
        <input data-f="foreman" type="text"
          style="all:unset;flex:1;min-width:0;background:#33333f;border-radius:4px;padding:2px 6px;user-select:text">
      </div>
      <div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">
        <span>模板</span>
        <input data-f="template" type="text"
          style="all:unset;flex:1;min-width:0;background:#33333f;border-radius:4px;padding:2px 6px;user-select:text">
      </div>
      <div style="color:#9aa0b4;margin-bottom:2px">兜底消息（foreman 问不到时发）</div>
      <textarea data-f="message" rows="3"
        style="all:unset;box-sizing:border-box;width:100%;background:#33333f;border-radius:4px;padding:4px 6px;user-select:text;resize:vertical"></textarea>
      <div style="display:flex;gap:6px;margin-top:8px">
        <button data-f="save" style="all:unset;cursor:pointer;flex:1;text-align:center;background:#2f6fed;border-radius:4px;padding:4px 0">保存</button>
        <button data-f="send" style="all:unset;cursor:pointer;flex:1;text-align:center;background:#2a2a35;border-radius:4px;padding:4px 0">立即发送</button>
        <button data-f="pause" style="all:unset;cursor:pointer;flex:1;text-align:center;background:#2a2a35;border-radius:4px;padding:4px 0">暂停</button>
      </div>
      <div data-f="log" style="margin-top:6px;color:#9aa0b4;word-break:break-all"></div>
    </div>
  `;
  document.documentElement.appendChild(panel);

  const $ = (name) => panel.querySelector(`[data-f="${name}"]`);
  const elInterval = $('interval');
  const elForeman = $('foreman');
  const elTemplate = $('template');
  const elMessage = $('message');
  const elStatus = $('status');
  const elLog = $('log');
  const elBody = $('body');
  const elPause = $('pause');

  function fmt(sec) {
    const h = Math.floor(sec / 3600);
    const m = Math.floor((sec % 3600) / 60);
    const s = sec % 60;
    const mm = String(m).padStart(2, '0');
    const ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }

  let logTimer = 0;
  function log(msg) {
    elLog.textContent = msg;
    clearTimeout(logTimer);
    logTimer = setTimeout(() => (elLog.textContent = ''), 8000);
  }

  function updatePanel() {
    if (!cfg.enabled) {
      elStatus.textContent = '已暂停';
    } else if (pausedLive) {
      elStatus.textContent = '已暂停·自动继续';
    } else if (mode === 'delay') {
      elStatus.textContent = `停止后 ${fmt(remainingSec)}`;
    } else {
      elStatus.textContent = sawBusy ? '运行中·等停止' : '等 agent 运行';
    }
    elPause.textContent = cfg.enabled ? '暂停' : '继续';
  }

  elInterval.value = cfg.delayMin;
  elForeman.value = cfg.foremanUrl;
  elTemplate.value = cfg.messageTemplate;
  elMessage.value = cfg.message;
  updatePanel();

  $('toggle').addEventListener('click', () => {
    panelCollapsed = !panelCollapsed;
    elBody.style.display = panelCollapsed ? 'none' : '';
    $('toggle').textContent = panelCollapsed ? '▸' : '—';
  });

  $('save').addEventListener('click', () => {
    const v = parseFloat(elInterval.value);
    if (v >= 0.5 && v <= 1440) {
      cfg.delayMin = v;
    } else {
      elInterval.value = cfg.delayMin;
    }
    const url = elForeman.value.trim().replace(/\/+$/, '');
    cfg.foremanUrl = /^https?:\/\//.test(url) ? url : cfg.foremanUrl;
    if (!/^https?:\/\//.test(url)) elForeman.value = cfg.foremanUrl;
    cfg.messageTemplate = elTemplate.value.trim() || '跑{target}';
    elTemplate.value = cfg.messageTemplate;
    cfg.message = elMessage.value.trim() || DEFAULT_MESSAGE;
    elMessage.value = cfg.message;
    saveCfg();
    if (mode === 'delay') remainingSec = delaySeconds();
    updatePanel();
    log('已保存');
  });

  $('send').addEventListener('click', () => sendMessage());

  function togglePause() {
    cfg.enabled = !cfg.enabled;
    if (cfg.enabled) {
      // 恢复后重新监视：等下一次「运行中 → 停止」再倒计时
      mode = 'watch';
      sawBusy = false;
    }
    remainingSec = 0;
    saveCfg();
    updatePanel();
  }

  elPause.addEventListener('click', togglePause);

  // ---------- 油猴菜单 ----------

  GM_registerMenuCommand('立即发送一次', () => sendMessage());
  GM_registerMenuCommand('发一次继续', () => sendResume());
  GM_registerMenuCommand('暂停 / 继续', () => togglePause());
  GM_registerMenuCommand('显示 / 收起面板', () => $('toggle').click());
})();
